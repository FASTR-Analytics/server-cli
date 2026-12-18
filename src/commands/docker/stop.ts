import { getConfig } from "../../core/config.ts";
import { ServerStore } from "../../core/server-store.ts";
import { resolveTargets } from "../../core/tag-resolver.ts";
import { Server } from "../../core/types.ts";
import { stopContainer } from "./stop-container.ts";
import { stopAdminContainer } from "./stop-admin-container.ts";
import { colors } from "../../utils/colors.ts";
import { describeBusy, getInstanceBusy } from "../../utils/instance-busy.ts";

// Read by the crash-check cron job so a deliberate stop doesn't alert or
// auto-restart. WB_STATE_DIR is only for running wb somewhere other than the
// server (tests); the server always uses /var/lib/wb.
const STATE_DIR = Deno.env.get("WB_STATE_DIR") ?? "/var/lib/wb";

export async function markIntentionalStop(name: string): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);
  await Deno.writeTextFile(`${STATE_DIR}/intentional-stops`, `${name}:${ts}\n`, { append: true });
}

/** Stops every container belonging to a server (app, admin, valkey, postgres), marking each stop as intentional. */
export async function stopServerContainers(serverInfo: Server): Promise<void> {
  await markIntentionalStop(serverInfo.id);
  await stopContainer(serverInfo.id);
  if (serverInfo.adminVersion) {
    await markIntentionalStop(`${serverInfo.id}-admin`);
    await stopAdminContainer(serverInfo.id);
  }
  await markIntentionalStop(`${serverInfo.id}-valkey`);
  await stopContainer(`${serverInfo.id}-valkey`);
  await markIntentionalStop(`${serverInfo.id}-postgres`);
  await stopContainer(`${serverInfo.id}-postgres`, 30);
}

export async function handleStop(targets: string[], force: boolean = false): Promise<void> {
  const config = getConfig();
  const store = new ServerStore(config.serversFilePath);

  if (targets.length === 0) {
    console.error(colors.red("Error: Server ID(s) required"));
    console.error(colors.dim("Usage: wb stop <id1> [id2 ...] | @tag | server=VERSION | all"));
    Deno.exit(1);
  }

  let skipped = false;
  try {
    const resolvedIds = await resolveTargets(store, targets);

    for (const id of resolvedIds) {
      const serverInfo = await store.get(id);
      if (!serverInfo) {
        console.error(colors.red(`Error: Server '${id}' not found`));
        continue;
      }
      // A stop kills a generating results package or a running import.
      // An instance that cannot answer (down, hung) is not busy.
      const busy = await getInstanceBusy(serverInfo.port);
      if (busy && !force) {
        console.error(
          colors.red(
            `Skipping ${serverInfo.id}: ${describeBusy(busy)}. Wait for it to finish, or pass --force to stop anyway.`,
          ),
        );
        skipped = true;
        continue;
      }
      console.log("Stop container:", serverInfo.id, String(serverInfo.port));
      await stopServerContainers(serverInfo);

      try {
        const cmdRemoveNetwork = new Deno.Command("docker", {
          args: ["network", "rm", serverInfo.id],
          stdout: "piped",
          stderr: "piped",
        });
        await cmdRemoveNetwork.output();
      } catch {
        //
      }
    }
  } catch (error) {
    console.error(colors.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
    Deno.exit(1);
  }
  if (skipped) Deno.exit(1);
}
