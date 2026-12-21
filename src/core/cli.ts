import { parseArgs } from "@std/cli";
import { getConfig } from "./config.ts";
import { SUBDIRECTORIES } from "./constants.ts";
import { handleConfig } from "../commands/config/mod.ts";
import { handleInitDirs, handleRemoveDirs } from "../commands/dirs.ts";
import { handleInitNginx, handleRemoveNginx } from "../commands/nginx.ts";
import { handleInitSsl, handleRemoveSsl } from "../commands/ssl.ts";
import { handleListSsl, handleListNginx } from "../commands/list.ts";
import { handlePull } from "../commands/docker/pull.ts";
import { handleStop } from "../commands/docker/stop.ts";
import { handleRun } from "../commands/docker/run.ts";
import { handleRunCentral } from "../commands/docker/run-central.ts";
import { handleRestart } from "../commands/docker/restart.ts";
import { handleBackfillNames } from "../commands/docker/backfill-names.ts";
import { handlePrune } from "../commands/docker/prune.ts";
import { handleDebugValkey } from "../commands/docker/debug-valkey.ts";
import { handleFixValkey } from "../commands/docker/fix-valkey.ts";
import { handleRunPgAdmin } from "../commands/docker/run-pgadmin.ts";
import { handleStopPgAdmin } from "../commands/docker/stop-pgadmin.ts";
import { handleMoveVolume } from "../commands/move-volume.ts";
import { handleRestore } from "../commands/restore.ts";
import { showHelp } from "../utils/help.ts";
import { colors } from "../utils/colors.ts";

export async function runCLI(): Promise<void> {
  const config = getConfig();
  
  // For config commands, we need to parse arguments differently
  // so we don't consume flags that belong to subcommands
  const rawArgs = Deno.args;
  const [command, subcommand, ...rest] = rawArgs;

  // Parse top-level args only for non-config commands
  const needsArgParsing =
    command !== "config" &&
    command !== "c" &&
    command !== "init-dirs" &&
    command !== "remove-dirs" &&
    command !== "init-nginx" &&
    command !== "remove-nginx" &&
    command !== "init-ssl" &&
    command !== "remove-ssl" &&
    command !== "list-ssl" &&
    command !== "list-nginx" &&
    command !== "move-volume" &&
    command !== "restore";
  const args = needsArgParsing
    ? parseArgs(Deno.args, {
        boolean: ["pull", "interactive", "help", "force"],
        alias: {
          help: "h",
          force: "f",
        },
      })
    : {
        _: rawArgs,
        help: rawArgs.includes("--help") || rawArgs.includes("-h"),
        force: rawArgs.includes("--force") || rawArgs.includes("-f"),
        pull: false,
        interactive: rawArgs.includes("--interactive"),
      };

  // Handle help
  if (args.help || command === "help") {
    showHelp();
    Deno.exit(0);
  }

  // Handle config commands (with 'c' alias)
  if (command === "config" || command === "c") {
    if (!subcommand) {
      console.error(colors.red("Error: Config subcommand required"));
      console.error(
        colors.dim(
          "Usage: wb config <list|show|add|update|remove|validate|backup|restore|tag|untag>"
        )
      );
      Deno.exit(1);
    }
    await handleConfig(config.serversFilePath, subcommand as string, rest);
    Deno.exit(0);
  }

  // Handle init-dirs command
  if (command === "init-dirs") {
    const serverId = subcommand;
    if (!serverId) {
      console.error(colors.red("Error: Server ID required"));
      console.error(colors.dim("Usage: wb init-dirs <server-id>"));
      Deno.exit(1);
    }
    await handleInitDirs(
      config.serversFilePath,
      serverId,
      config.mountPath,
      SUBDIRECTORIES
    );
    Deno.exit(0);
  }

  // Handle remove-dirs command
  if (command === "remove-dirs") {
    const serverId = subcommand;
    if (!serverId) {
      console.error(colors.red("Error: Server ID required"));
      console.error(colors.dim("Usage: wb remove-dirs <server-id> [--force]"));
      Deno.exit(1);
    }
    const force = rawArgs.includes("--force") || rawArgs.includes("-f");
    await handleRemoveDirs(config.serversFilePath, serverId, config.mountPath, force);
    Deno.exit(0);
  }

  // Handle init-nginx command
  if (command === "init-nginx") {
    const serverId = subcommand;
    if (!serverId) {
      console.error(colors.red("Error: Server ID required"));
      console.error(colors.dim("Usage: wb init-nginx <server-id>"));
      Deno.exit(1);
    }
    await handleInitNginx(
      config.serversFilePath,
      serverId,
      config.domain,
      config.sitesAvailablePath,
      config.sitesEnabledPath
    );
    Deno.exit(0);
  }

  // Handle remove-nginx command
  if (command === "remove-nginx") {
    const serverId = subcommand;
    if (!serverId) {
      console.error(colors.red("Error: Server ID required"));
      console.error(colors.dim("Usage: wb remove-nginx <server-id>"));
      Deno.exit(1);
    }
    await handleRemoveNginx(
      config.serversFilePath,
      serverId,
      config.domain,
      config.sitesAvailablePath,
      config.sitesEnabledPath
    );
    Deno.exit(0);
  }

  // Handle init-ssl command
  if (command === "init-ssl") {
    const serverId = subcommand;
    if (!serverId) {
      console.error(colors.red("Error: Server ID required"));
      console.error(colors.dim("Usage: wb init-ssl <server-id>"));
      Deno.exit(1);
    }
    await handleInitSsl(config.serversFilePath, serverId, config.domain);
    Deno.exit(0);
  }

  // Handle remove-ssl command
  if (command === "remove-ssl") {
    const serverId = subcommand;
    if (!serverId) {
      console.error(colors.red("Error: Server ID required"));
      console.error(colors.dim("Usage: wb remove-ssl <server-id>"));
      Deno.exit(1);
    }
    await handleRemoveSsl(config.serversFilePath, serverId, config.domain);
    Deno.exit(0);
  }

  // Handle list-ssl command
  if (command === "list-ssl") {
    await handleListSsl();
    Deno.exit(0);
  }

  // Handle list-nginx command
  if (command === "list-nginx") {
    await handleListNginx(config.sitesAvailablePath, config.sitesEnabledPath, config.domain);
    Deno.exit(0);
  }

  // Handle pull command
  if (args.pull || command === "pull") {
    await handlePull();
    Deno.exit(0);
  }

  // Handle prune command
  if (command === "prune") {
    await handlePrune();
    Deno.exit(0);
  }

  // Handle stop command
  if (command === "stop") {
    // rest is raw, so drop flags (--force, -f, --interactive) from the targets
    const targets = [subcommand, ...rest].filter((a): a is string => !!a && !a.startsWith("-"));
    await handleStop(targets, args.force);
    Deno.exit(0);
  }

  // Handle run-pgadmin command
  if (command === "run-pgadmin") {
    await handleRunPgAdmin();
    Deno.exit(0);
  }

  // Handle stop-pgadmin command
  if (command === "stop-pgadmin") {
    await handleStopPgAdmin();
    Deno.exit(0);
  }

  // Handle run command (with 'start' alias)
  if (command === "run" || command === "start") {
    const targets = rest;
    if (subcommand) targets.unshift(subcommand);
    await handleRun(targets, args.interactive);
    Deno.exit(0);
  }

  // Handle run-central command
  if (command === "run-central") {
    const targets = rest;
    if (subcommand) targets.unshift(subcommand);
    await handleRunCentral(targets, args.interactive);
    Deno.exit(0);
  }

  // Handle move-volume command
  if (command === "move-volume") {
    const usage = "Usage: wb move-volume <id1> [id2 ...] | @tag | server=VERSION | all <new-volume> [--dry-run] [--force]";
    const knownFlags = new Set(["--dry-run", "--force", "-f"]);
    const moveArgs = rawArgs.slice(1);
    const unknownFlags = moveArgs.filter((a) => a.startsWith("-") && !knownFlags.has(a));
    if (unknownFlags.length > 0) {
      console.error(colors.red(`Error: Unknown option ${unknownFlags.join(", ")}`));
      console.error(colors.dim(usage));
      Deno.exit(1);
    }
    const positionals = moveArgs.filter((a) => !knownFlags.has(a));
    if (positionals.length < 2) {
      console.error(colors.red("Error: Server target(s) and new volume required"));
      console.error(colors.dim(usage));
      Deno.exit(1);
    }
    const newVolume = positionals[positionals.length - 1];
    const targets = positionals.slice(0, -1);
    if (newVolume === "all" || newVolume.startsWith("@") || newVolume.startsWith("server=")) {
      console.error(colors.red(`Error: The new volume must be the last argument (got '${newVolume}')`));
      console.error(colors.dim(usage));
      Deno.exit(1);
    }
    await handleMoveVolume(config.serversFilePath, targets, newVolume, config.mountPath, {
      dryRun: moveArgs.includes("--dry-run"),
      force: args.force,
    });
    Deno.exit(0);
  }

  // Handle restore command
  if (command === "restore") {
    const usage =
      "Usage: wb restore <id> --into <new-id> [--volume <name>] [--skip-csvs] [--no-public] [--snapshot latest|<id>|YYYY-MM-DD] [--dry-run]\n" +
      "       wb restore <id...> | @tag | all --in-place [--snapshot latest|<id>|YYYY-MM-DD] [--dry-run] [--force]";
    const valueFlags = new Set(["--into", "--snapshot", "--volume"]);
    const boolFlags = new Set(["--in-place", "--skip-csvs", "--no-public", "--dry-run", "--force", "-f"]);
    const values: Record<string, string> = {};
    const present = new Set<string>();
    const positionals: string[] = [];
    const restoreArgs = rawArgs.slice(1);
    for (let i = 0; i < restoreArgs.length; i++) {
      const a = restoreArgs[i];
      if (valueFlags.has(a)) {
        const v = restoreArgs[i + 1];
        if (!v || v.startsWith("-")) {
          console.error(colors.red(`Error: ${a} needs a value`));
          console.error(colors.dim(usage));
          Deno.exit(1);
        }
        values[a] = v;
        i++;
      } else if (boolFlags.has(a)) {
        present.add(a);
      } else if (a.startsWith("-")) {
        console.error(colors.red(`Error: Unknown option ${a}`));
        console.error(colors.dim(usage));
        Deno.exit(1);
      } else {
        positionals.push(a);
      }
    }
    const into = values["--into"];
    const inPlace = present.has("--in-place");
    const fail = (message: string) => {
      console.error(colors.red(`Error: ${message}`));
      console.error(colors.dim(usage));
      Deno.exit(1);
    };
    if (positionals.length === 0) fail("Server ID required");
    if (!into && !inPlace) {
      fail("Choose --into <new-id> (a copy next to the live instance) or --in-place (replace the live data)");
    }
    if (into && inPlace) fail("--into and --in-place can't be used together");
    if (!into && (values["--volume"] || present.has("--skip-csvs"))) {
      fail("--volume and --skip-csvs only apply to --into (an in-place restore is always complete)");
    }
    if (!into && present.has("--no-public")) {
      fail("--no-public only applies to --into (an in-place restore keeps the address it has)");
    }
    if (into && (present.has("--force") || present.has("-f"))) fail("--force only applies to --in-place (--into asks nothing)");
    await handleRestore(config.serversFilePath, positionals, config.mountPath, {
      into,
      inPlace,
      snapshot: values["--snapshot"],
      volume: values["--volume"],
      skipCsvs: present.has("--skip-csvs"),
      isPublic: !!into && !present.has("--no-public"),
      dryRun: present.has("--dry-run"),
      force: present.has("--force") || present.has("-f"),
    });
    Deno.exit(0);
  }

  // Handle restart command
  if (command === "restart") {
    // rest is raw, so drop flags (--force, -f, --interactive) from the targets
    const targets = [subcommand, ...rest].filter((a): a is string => !!a && !a.startsWith("-"));
    await handleRestart(targets, args.interactive, args.force);
    Deno.exit(0);
  }

  // Handle backfill-names command
  if (command === "backfill-names") {
    const targets = rest;
    if (subcommand) targets.unshift(subcommand);
    await handleBackfillNames(targets);
    Deno.exit(0);
  }

  // Handle debug-valkey command
  if (command === "debug-valkey") {
    if (!subcommand) {
      console.error(colors.red("Error: Server ID required"));
      console.error(colors.dim("Usage: wb debug-valkey <server-id>"));
      Deno.exit(1);
    }
    await handleDebugValkey(subcommand);
    Deno.exit(0);
  }

  // Handle fix-valkey command
  if (command === "fix-valkey") {
    if (!subcommand) {
      console.error(colors.red("Error: Server ID required"));
      console.error(colors.dim("Usage: wb fix-valkey <server-id>"));
      Deno.exit(1);
    }
    await handleFixValkey(subcommand);
    Deno.exit(0);
  }

  // If no command matched, show help
  showHelp();
}