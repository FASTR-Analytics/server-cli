import { join } from "@std/path";
import { ServerStore } from "../core/server-store.ts";
import { resolveTargets } from "../core/tag-resolver.ts";
import { allocatePort } from "../core/port-utils.ts";
import { SUBDIRECTORIES } from "../core/constants.ts";
import { Server } from "../core/types.ts";
import { markIntentionalStop, stopServerContainers } from "./docker/stop.ts";
import { postgresRunArgs, runContainer } from "./docker/run-container.ts";
import { nginxIsActive, setupNginx } from "./nginx.ts";
import { setupSsl } from "./ssl.ts";
import { getConfig } from "../core/config.ts";
import { colors } from "../utils/colors.ts";
import { requireDnsPointsHere } from "../utils/dns.ts";
import { extractPortFromNginxFile } from "../utils/nginx-parser.ts";
import { describeBusy, getInstanceBusy } from "../utils/instance-busy.ts";

// Restores instances from the off-site restic backup made nightly by
// fastr-backup.sh (see the fastr-backup handover folder). That script stores:
//   - one "files" snapshot of the data volume (host "fastr", tag "files"),
//     without each instance's databases/pgdata folder;
//   - one snapshot per Postgres container (tags "db" + "<id>-postgres"),
//     holding a pg_dumpall as /<id>-postgres.sql.
// wb reads the repository location, keys and password from the backup's own
// config file at run time; none of them are built into wb.

export type RestoreOptions = {
  /** Restore into a new instance with this id instead of over the original. */
  into?: string;
  /** Replace the instance's own data (the live folder is set aside, not deleted). */
  inPlace: boolean;
  /** latest (default), a files snapshot id, or a UTC date YYYY-MM-DD. */
  snapshot?: string;
  /** --into only: which volume the copy goes on (default: the source's). */
  volume?: string;
  /** --into only: leave out results-package CSVs. */
  skipCsvs: boolean;
  /** --into only: also set up the copy's nginx site and certificate (the default). */
  isPublic: boolean;
  /** Print the plan and space check, change nothing. */
  dryRun: boolean;
  /** Skip the typed confirmation (in-place only; there is no busy override). */
  force: boolean;
};

const BACKUP_CONF = Deno.env.get("FASTR_BACKUP_CONF") ??
  "/etc/fastr-backup/fastr-backup.conf";
const BACKUP_HOST = "fastr";
// A loaded database takes several times the space of its dump (Nigeria: 4 GB
// dump → 20 GB on disk). Only used for the space check, so it errs high.
const DB_SIZE_FACTOR = 6;
// The nightly run dumps every database, then backs up files; a database dump
// further than this before the files snapshot is from a different night.
const SAME_RUN_WINDOW_MS = 12 * 3600 * 1000;
const READY_TIMEOUT_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 3 * 60 * 1000;

type Snapshot = {
  id: string;
  short_id: string;
  time: string;
  paths: string[];
  tags?: string[];
  summary?: { total_bytes_processed?: number };
};

type Tree = { path: string; bytes: number; files: number; csvBytes: number };

type RestorePlan = {
  mode: "into" | "in-place";
  /** The instance whose backup is used. */
  source: Server;
  /** The instance that ends up running the restored data. */
  target: Server;
  /** --into: the target isn't in servers.json yet and is added at the end. */
  addToConfig: boolean;
  basePath: string;
  /** Where the instance's folder ends up. */
  finalDir: string;
  /** Where the restore is built: a staging folder in-place, finalDir for --into. */
  workDir: string;
  /** In-place: where the live folder is moved to, if there is one. */
  asideDir?: string;
  filesSnap: Snapshot;
  dbSnap: Snapshot;
  tree: Tree;
  skipCsvs: boolean;
  isPublic: boolean;
  dumpBytes: number;
  needBytes: number;
};

/** "1.28 GB", or "350 MB" under a gigabyte so small instances don't read as 0. */
function size(b: number): string {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  return `${Math.max(1, Math.round(b / 1024 ** 2))} MB`;
}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const shortTime = (iso: string) =>
  new Date(Date.parse(iso)).toISOString().slice(0, 16).replace("T", " ") + " UTC";

function stamp(): string {
  return new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
}

async function runCommand(
  cmd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const output = await new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
}

/** True when a folder holds no files at all (empty sub-folders are fine). */
async function hasNoFiles(dir: string): Promise<boolean> {
  const find = await runCommand("find", [dir, "-type", "f", "-print", "-quit"]);
  if (find.code !== 0) throw new Error(`could not look inside ${dir}: ${find.stderr.trim()}`);
  return find.stdout.trim() === "";
}

async function availableBytes(path: string): Promise<number> {
  const df = await runCommand("df", ["--block-size=1", "--output=avail", path]);
  if (df.code !== 0) {
    throw new Error(`could not check available space on ${path}: ${df.stderr.trim()}`);
  }
  return parseInt(df.stdout.trim().split("\n").pop()!.trim(), 10);
}

async function isContainerRunning(name: string): Promise<boolean> {
  const result = await runCommand("docker", ["inspect", "--format", "{{.State.Running}}", name]);
  return result.code === 0 && result.stdout.trim() === "true";
}

/////////////////
//   restic    //
/////////////////

// restic runs through bash so the backup's config file is read exactly as the
// backup script reads it (it is a shell file of `export` lines).
const RESTIC_WRAPPER = 'set -a; source "$0" || exit 2; set +a; exec restic "$@"';

function resticArgs(args: string[]): string[] {
  return ["-c", RESTIC_WRAPPER, BACKUP_CONF, ...args];
}

async function resticOutput(args: string[]): Promise<string> {
  const result = await runCommand("bash", resticArgs(args));
  if (result.code !== 0) {
    const detail = result.stderr.trim().split("\n").slice(-3).join(" | ");
    throw new Error(`restic ${args[0]} failed: ${detail || `exit code ${result.code}`}`);
  }
  return result.stdout;
}

async function listSnapshots(tags: string): Promise<Snapshot[]> {
  const out = await resticOutput([
    "snapshots", "--no-lock", "--json", "--host", BACKUP_HOST, "--tag", tags,
  ]);
  const snaps = JSON.parse(out || "[]") as Snapshot[] | null;
  return (snaps ?? []).sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
}

/** latest | snapshot id (or its start) | YYYY-MM-DD (the last one that UTC day). */
function pickFilesSnapshot(snaps: Snapshot[], selector: string): Snapshot {
  if (snaps.length === 0) {
    throw new Error("the backup has no files snapshot yet");
  }
  if (selector === "latest") return snaps[snaps.length - 1];
  if (/^\d{4}-\d{2}-\d{2}$/.test(selector)) {
    const onDay = snaps.filter((s) => new Date(Date.parse(s.time)).toISOString().startsWith(selector));
    if (onDay.length === 0) {
      const days = [...new Set(snaps.map((s) => new Date(Date.parse(s.time)).toISOString().slice(0, 10)))];
      throw new Error(`no backup was taken on ${selector} (UTC). Days available: ${days.join(", ")}`);
    }
    return onDay[onDay.length - 1];
  }
  const matches = snaps.filter((s) => s.id.startsWith(selector));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`snapshot id '${selector}' is ambiguous; give more of it`);
  throw new Error(`no files snapshot has id '${selector}'. Use latest, a date (YYYY-MM-DD) or an id from: restic snapshots --tag files`);
}

/** The database dump taken in the same nightly run as the files snapshot. */
function pickDbSnapshot(snaps: Snapshot[], filesSnap: Snapshot): Snapshot | null {
  const filesTime = Date.parse(filesSnap.time);
  const before = snaps.filter((s) => {
    const t = Date.parse(s.time);
    return t <= filesTime && filesTime - t <= SAME_RUN_WINDOW_MS;
  });
  return before.length > 0 ? before[before.length - 1] : null;
}

// Instance folders found at the top of each backed-up data path, per snapshot,
// so a batch lists each volume once.
const folderCache = new Map<string, Map<string, string[]>>();

type LsNode = { struct_type?: string; type?: string; path?: string; name?: string; size?: number };

function parseLs(out: string): LsNode[] {
  return out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as LsNode)
    .filter((n) => n.struct_type === "node");
}

async function instanceFolders(snap: Snapshot): Promise<Map<string, string[]>> {
  const cached = folderCache.get(snap.id);
  if (cached) return cached;
  // Instance data lives on the volumes under /mnt; the other paths are config.
  const dataPaths = snap.paths.filter((p) => p.startsWith("/mnt/"));
  const folders = new Map<string, string[]>();
  for (const root of dataPaths.length > 0 ? dataPaths : snap.paths) {
    const nodes = parseLs(await resticOutput(["ls", "--no-lock", "--json", snap.id, root]));
    for (const n of nodes) {
      if (n.type !== "dir" || !n.path || !n.name || n.path === root) continue;
      folders.set(n.name, [...(folders.get(n.name) ?? []), n.path]);
    }
  }
  folderCache.set(snap.id, folders);
  return folders;
}

/** Locates the instance's folder in the snapshot and measures what will be restored. */
async function findTree(snap: Snapshot, folder: string, preferBase: string, skipCsvs: boolean): Promise<Tree> {
  const candidates = (await instanceFolders(snap)).get(folder) ?? [];
  let path: string;
  if (candidates.length === 0) {
    throw new Error(`folder '${folder}' is not in the files backup of ${shortTime(snap.time)}`);
  } else if (candidates.length === 1) {
    path = candidates[0];
  } else {
    const preferred = candidates.find((c) => c === join(preferBase, folder));
    if (!preferred) {
      throw new Error(`folder '${folder}' is in the backup more than once (${candidates.join(", ")})`);
    }
    path = preferred;
  }
  const nodes = parseLs(await resticOutput(["ls", "--no-lock", "--json", "--recursive", snap.id, path]));
  const skipped = [`${path}/valkey/`, `${path}/databases/pgdata/`];
  let bytes = 0, files = 0, csvBytes = 0;
  for (const n of nodes) {
    if (n.type !== "file" || !n.path) continue;
    if (skipped.some((s) => n.path!.startsWith(s))) continue;
    const size = n.size ?? 0;
    if (n.path.toLowerCase().endsWith(".csv")) {
      csvBytes += size;
      if (skipCsvs) continue;
    }
    bytes += size;
    files++;
  }
  return { path, bytes, files, csvBytes };
}

/////////////////
//  pre-flight //
/////////////////

async function planOne(
  store: ServerStore,
  source: Server,
  options: RestoreOptions,
  filesSnaps: Snapshot[],
  mountPath: string,
): Promise<RestorePlan> {
  if (source.mode === "central") {
    throw new Error("central servers aren't covered by wb restore");
  }
  const filesSnap = pickFilesSnapshot(filesSnaps, options.snapshot ?? "latest");
  const dbSnaps = await listSnapshots(`db,${source.id}-postgres`);
  const dbSnap = pickDbSnapshot(dbSnaps, filesSnap);
  if (!dbSnap) {
    throw new Error(
      dbSnaps.length === 0
        ? `the backup has no database dump for ${source.id}-postgres`
        : `no database dump for ${source.id}-postgres from the same run as the files snapshot of ${shortTime(filesSnap.time)}`,
    );
  }

  const sourceBase = source.volume ? join("/mnt", source.volume) : mountPath;
  const folder = source.instanceDir || source.id;

  let target: Server;
  let addToConfig = false;
  let basePath: string;
  let finalDir: string;
  let workDir: string;
  let asideDir: string | undefined;

  if (options.into) {
    const servers = await store.read();
    const existing = servers.find((s) => s.id === options.into);
    if (existing) {
      if (options.volume && existing.volume !== options.volume) {
        throw new Error(`'${existing.id}' is already configured on volume ${existing.volume ?? "(default)"}; drop --volume or change it with wb c update`);
      }
      target = existing;
    } else {
      target = {
        id: options.into,
        label: `Restored copy of ${source.label}`,
        port: allocatePort(servers),
        serverVersion: source.serverVersion,
        ...(source.adminVersion ? { adminVersion: source.adminVersion } : {}),
        french: source.french ?? false,
        portuguese: source.portuguese ?? false,
        ethiopian: source.ethiopian ?? false,
        fiscalYear: source.fiscalYear ?? "none",
        ...(source.countryIso3 ? { countryIso3: source.countryIso3 } : {}),
        openAccess: source.openAccess ?? false,
        ...(options.volume ?? source.volume ? { volume: options.volume ?? source.volume } : {}),
      };
      addToConfig = true;
    }
    basePath = target.volume ? join("/mnt", target.volume) : mountPath;
    finalDir = join(basePath, target.instanceDir || target.id);
    workDir = finalDir;
    for (const name of [target.id, `${target.id}-postgres`]) {
      if (await isContainerRunning(name)) {
        throw new Error(`container '${name}' is running; a copy can only be restored into an instance that isn't running`);
      }
    }
    if (finalDir === join(sourceBase, folder)) {
      throw new Error(`'${target.id}' uses the same folder as '${source.id}' (${finalDir})`);
    }
    if ((await pathExists(finalDir)) && !(await hasNoFiles(finalDir))) {
      throw new Error(`${finalDir} already holds files; a copy needs an empty or missing folder (wb remove-dirs ${target.id})`);
    }
    const { domain, sitesAvailablePath } = getConfig();
    // Left from an earlier copy with the same id: wb run refuses a site file
    // for another port, so say so before restoring rather than after
    const siteFile = join(sitesAvailablePath, `${target.id}.${domain}`);
    const sitePort = await extractPortFromNginxFile(siteFile);
    if (sitePort !== null && sitePort !== target.port) {
      throw new Error(`an old nginx site for '${target.id}' points to port ${sitePort}, but the copy will use ${target.port}; remove ${siteFile} and its link in sites-enabled first`);
    }
    if (options.isPublic) {
      if (!Deno.env.get("CERTBOT_EMAIL")) {
        throw new Error("CERTBOT_EMAIL is not set, so no certificate can be requested (or pass --no-public)");
      }
      await requireDnsPointsHere(target.id, domain);
    }
  } else {
    target = source;
    basePath = sourceBase;
    finalDir = join(basePath, folder);
    workDir = `${finalDir}.restoring`;
    if (await pathExists(workDir)) {
      throw new Error(`${workDir} is left over from an earlier restore; remove it first (rm -rf ${workDir})`);
    }
    if (await pathExists(finalDir)) asideDir = `${finalDir}.before-restore-${stamp()}`;
    // Stopping kills a generating results package or a running import. No
    // override: --force only skips the confirmation prompt
    const busy = await getInstanceBusy(source.port);
    if (busy) throw new Error(`${describeBusy(busy)} (wait for it to finish)`);
  }

  if (!(await pathExists(basePath))) {
    throw new Error(`volume path ${basePath} not found (is the volume mounted?)`);
  }

  const skipCsvs = options.into ? options.skipCsvs : false;
  const tree = await findTree(filesSnap, folder, sourceBase, skipCsvs);
  const dumpBytes = dbSnap.summary?.total_bytes_processed ?? 0;
  return {
    mode: options.into ? "into" : "in-place",
    source,
    target,
    addToConfig,
    basePath,
    finalDir,
    workDir,
    asideDir,
    filesSnap,
    dbSnap,
    tree,
    skipCsvs,
    isPublic: options.isPublic,
    dumpBytes,
    needBytes: tree.bytes + dumpBytes * DB_SIZE_FACTOR,
  };
}

/////////////////
//   restore   //
/////////////////

function step(text: string): void {
  console.log(colors.cyan(`  ${text}`));
}

async function restoreFiles(plan: RestorePlan): Promise<void> {
  step(
    `Restoring files from ${plan.filesSnap.short_id} (${plan.tree.files} files, ${size(plan.tree.bytes)}${plan.skipCsvs ? ", without CSVs" : ""})...`,
  );
  const started = Date.now();
  // Patterns starting with / are relative to the restored folder, so a
  // "valkey" folder deeper down (e.g. inside a run) is still restored.
  const excludes = ["--exclude", "/valkey", "--exclude", "/databases/pgdata"];
  if (plan.skipCsvs) excludes.push("--iexclude", "*.csv");
  const status = await new Deno.Command("bash", {
    args: resticArgs([
      "restore", `${plan.filesSnap.id}:${plan.tree.path}`, "--target", plan.workDir, ...excludes,
    ]),
    stdout: "inherit",
    stderr: "inherit",
  }).spawn().status;
  if (!status.success) throw new Error(`file restore failed (restic exit code ${status.code})`);

  for (const sub of SUBDIRECTORIES) {
    await Deno.mkdir(join(plan.workDir, sub), { recursive: true });
  }
  await Deno.chmod(join(plan.workDir, "runs"), 0o777);
  console.log(colors.green(`  ✓ Files restored in ${Math.round((Date.now() - started) / 1000)}s`));
}

async function waitForPostgres(name: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const logs = await runCommand("docker", ["logs", name]);
    // The image's first start creates the cluster on a temporary server, then
    // restarts; only after this line is the real server up.
    if ((logs.stdout + logs.stderr).includes("PostgreSQL init process complete")) {
      const ready = await runCommand("docker", ["exec", name, "pg_isready", "-q", "-U", "postgres"]);
      if (ready.code === 0) return;
    }
    if (!(await isContainerRunning(name))) {
      throw new Error(`temporary Postgres container stopped while starting (see: docker logs ${name})`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`temporary Postgres container wasn't ready after ${READY_TIMEOUT_MS / 60000} minutes`);
}

async function psql(container: string, db: string, sql: string): Promise<{ ok: boolean; out: string }> {
  const r = await runCommand("docker", ["exec", container, "psql", "-X", "-U", "postgres", "-d", db, "-Atc", sql]);
  return { ok: r.code === 0, out: (r.code === 0 ? r.stdout : r.stderr).trim() };
}

async function removeTempPostgres(name: string): Promise<void> {
  if (await isContainerRunning(name)) {
    try {
      await markIntentionalStop(name);
    } catch {
      // only stops the crash-check from alerting; not needed to stop it
    }
    // A clean shutdown, so the data folder is consistent when wb run starts
    // the real container on it.
    const stop = await runCommand("docker", ["stop", "-t", "120", name]);
    if (stop.code !== 0) throw new Error(`could not stop ${name}: ${stop.stderr.trim()}`);
  }
  await runCommand("docker", ["rm", name]);
}

async function restoreDatabase(plan: RestorePlan): Promise<void> {
  const temp = `${plan.target.id}-restore-postgres`;
  step(`Loading the database from ${plan.dbSnap.short_id} (${size(plan.dumpBytes)} dump) into a temporary container...`);
  const started = Date.now();

  // Left over from an earlier failed run of this command; its data is on disk,
  // not in the container.
  await runCommand("docker", ["rm", "-f", temp]);
  const run = await runCommand("docker", postgresRunArgs({
    name: temp,
    network: "none",
    instanceDirPath: plan.workDir,
  }));
  if (run.code !== 0) throw new Error(`could not start temporary Postgres: ${run.stderr.trim()}`);

  try {
    await waitForPostgres(temp);

    const errFile = await Deno.makeTempFile({ prefix: "wb-restore-", suffix: ".log" });
    try {
      const pipeline = 'set -a; source "$1" || exit 2; set +a\n' +
        'restic dump "$2" "$3" | docker exec -i "$4" psql -X -q -U postgres -d postgres >/dev/null 2>"$5"\n' +
        's=("${PIPESTATUS[@]}")\n' +
        '[ "${s[0]}" = 0 ] || exit 10\n[ "${s[1]}" = 0 ] || exit 11\n';
      const load = await new Deno.Command("bash", {
        args: ["-c", pipeline, "wb-restore", BACKUP_CONF, plan.dbSnap.id, `/${plan.source.id}-postgres.sql`, temp, errFile],
        stdout: "inherit",
        stderr: "inherit",
      }).spawn().status;
      if (load.code === 10) throw new Error("reading the database dump from the backup failed (see the restic error above)");
      if (load.code !== 0) throw new Error(`loading the database failed (exit code ${load.code}); psql messages in ${errFile}`);

      // pg_dumpall recreates the postgres role, which the new cluster already has
      const errors = (await Deno.readTextFile(errFile)).split("\n")
        .filter((l) => l.includes("ERROR:") && !/role "[^"]+" already exists/.test(l));
      if (errors.length > 0) {
        await Deno.copyFile(errFile, join(plan.workDir, "restore-errors.log"));
        throw new Error(
          `the database loaded with ${errors.length} error(s), so it is incomplete:\n    ${errors.slice(0, 5).join("\n    ")}\n  All messages: ${join(plan.workDir, "restore-errors.log")}`,
        );
      }
    } finally {
      await Deno.remove(errFile).catch(() => {});
    }

    const dbs = await psql(temp, "postgres", "select string_agg(datname, ', ' order by datname) from pg_database where not datistemplate and datname <> 'postgres'");
    console.log(colors.green(`  ✓ Database loaded in ${Math.round((Date.now() - started) / 1000)}s with no errors (databases: ${dbs.out || "none"})`));

    if (plan.mode === "into") {
      // A copy must not import from DHIS2 alongside the real instance
      const off = await psql(temp, "main", "update dataset_hmis_scheduled_imports set enabled = false where enabled");
      if (off.ok) {
        const n = off.out.replace(/^UPDATE /, "");
        console.log(colors.green(`  ✓ Scheduled DHIS2 imports switched off in the copy (${n} ${n === "1" ? "was" : "were"} on)`));
      } else if (/does not exist/.test(off.out)) {
        console.log(colors.dim("  (this version has no scheduled DHIS2 imports to switch off)"));
      } else {
        throw new Error(`could not switch off scheduled DHIS2 imports in the copy: ${off.out}`);
      }
    }
  } finally {
    try {
      await removeTempPostgres(temp);
    } catch (error) {
      // Reported, not thrown, so it can't hide an earlier error. wb run
      // can't start on the folder while this container still has it open.
      console.log(colors.yellow(`  ⚠️  ${errorMessage(error)}. Remove it by hand: docker rm -f ${temp}`));
    }
  }
}

async function waitForHttp(port: number): Promise<number | null> {
  const deadline = Date.now() + HTTP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      if (response.status < 500) return response.status;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  return null;
}

async function startAndCheck(server: Server): Promise<void> {
  step("Starting...");
  await runContainer(server);
  const status = await waitForHttp(server.port);
  if (status === null) {
    console.log(colors.yellow(`  ⚠️  The app isn't answering on port ${server.port} after ${HTTP_TIMEOUT_MS / 60000} minutes. Check: docker logs ${server.id}`));
  } else {
    console.log(colors.green(`  ✓ App is answering (HTTP ${status} on port ${server.port})`));
  }
}

/** Gives a running copy its public address: nginx site, certificate, check. */
async function publish(server: Server): Promise<void> {
  const { domain, sitesAvailablePath, sitesEnabledPath } = getConfig();
  const name = `${server.id}.${domain}`;
  try {
    step(`Setting up https://${name}...`);
    await setupNginx(server, domain, sitesAvailablePath, sitesEnabledPath);
    await setupSsl(server.id, domain);
    if (!(await nginxIsActive())) {
      throw new Error("nginx is NOT running after the certificate step; check it now: service nginx status");
    }
  } catch (error) {
    throw new Error(
      `${errorMessage(error)}\n  The copy itself is restored and running on port ${server.port}; only its public address is missing.\n  Once fixed, run: wb init-nginx ${server.id} && wb init-ssl ${server.id}`,
    );
  }
  // Asked of this server's own nginx, so no resolver's cache matters. curl also
  // checks that the certificate is valid for the name.
  let result = { code: 1, stdout: "", stderr: "" };
  for (let i = 0; i < 5; i++) {
    result = await runCommand("curl", [
      "-sS", "-o", "/dev/null", "-m", "15", "-w", "%{http_code}",
      "--resolve", `${name}:443:127.0.0.1`, `https://${name}/`,
    ]);
    if (result.code === 0 && Number(result.stdout) < 500) {
      console.log(colors.green(`  ✓ https://${name} is answering (HTTP ${result.stdout})`));
      return;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(colors.yellow(`  ⚠️  https://${name} is set up but isn't answering properly (${result.stderr.trim() || `HTTP ${result.stdout}`})`));
}

async function restoreInto(store: ServerStore, plan: RestorePlan): Promise<void> {
  try {
    await restoreFiles(plan);
    await restoreDatabase(plan);
  } catch (error) {
    throw new Error(
      `${errorMessage(error)}\n  Nothing live was touched. Remove the partial copy before retrying: rm -rf ${plan.workDir}`,
    );
  }
  if (plan.addToConfig) {
    await store.add(plan.target);
    console.log(colors.green(`  ✓ Added '${plan.target.id}' to the config (port ${plan.target.port})`));
  }
  await startAndCheck(plan.target);
  if (plan.isPublic) await publish(plan.target);
}

async function restoreInPlace(plan: RestorePlan): Promise<void> {
  const { source } = plan;
  // Built next to the live folder while the instance keeps running, so it is
  // only down for the swap.
  try {
    await restoreFiles(plan);
    await restoreDatabase(plan);
  } catch (error) {
    throw new Error(
      `${errorMessage(error)}\n  The live instance was not touched. Remove the staging folder before retrying: rm -rf ${plan.workDir}`,
    );
  }

  // Re-checked: the restore can take long enough for someone to start work
  const busy = await getInstanceBusy(source.port);
  if (busy) {
    throw new Error(
      `${describeBusy(busy)}, so it was not stopped. The restored data is ready at ${plan.workDir}; remove it (rm -rf ${plan.workDir}) and re-run once the work has finished`,
    );
  }

  step("Stopping the live instance...");
  await stopServerContainers(source);
  const mustBeStopped = [
    source.id,
    `${source.id}-postgres`,
    `${source.id}-valkey`,
    ...(source.adminVersion ? [`${source.id}-admin`] : []),
  ];
  for (const name of mustBeStopped) {
    if (await isContainerRunning(name)) {
      throw new Error(
        `container '${name}' is still running, so the data was not swapped. Stop it (docker stop ${name}) and re-run, after removing ${plan.workDir}`,
      );
    }
  }

  if (plan.asideDir) {
    await Deno.rename(plan.finalDir, plan.asideDir);
  }
  try {
    await Deno.rename(plan.workDir, plan.finalDir);
  } catch (error) {
    if (plan.asideDir) await Deno.rename(plan.asideDir, plan.finalDir).catch(() => {});
    throw new Error(`could not move the restored data into place: ${errorMessage(error)}. Start the old data again with: wb run ${source.id}`);
  }
  if (plan.asideDir) {
    console.log(colors.green(`  ✓ Live data set aside at ${plan.asideDir}`));
  }
  console.log(colors.green(`  ✓ Restored data moved to ${plan.finalDir}`));

  await startAndCheck(source);
}

/////////////////
//   command   //
/////////////////

function formatPlanTable(plans: RestorePlan[]): string {
  const rows = plans.map((p) => [
    p.mode === "into" ? `${p.source.id} → ${p.target.id}` : p.source.id,
    shortTime(p.filesSnap.time),
    p.finalDir,
    `${size(p.tree.bytes)}${p.skipCsvs ? ` (+${size(p.tree.csvBytes)} CSVs left out)` : ""}`,
    `${size(p.dumpBytes)}`,
  ]);
  const headers = ["Instance", "Backup", "Restores to", "Files", "DB dump"];
  const all = [headers, ...rows];
  const widths = headers.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  const line = (r: string[]) => "  " + r.map((cell, i) => cell.padEnd(widths[i])).join("  ");
  return [colors.bold(line(headers)), ...rows.map((r) => line(r))].join("\n");
}

export async function handleRestore(
  filePath: string,
  targets: string[],
  mountPath: string,
  options: RestoreOptions,
): Promise<void> {
  const store = new ServerStore(filePath);

  if (!(await pathExists(BACKUP_CONF))) {
    console.error(colors.red(`Error: The backup config ${BACKUP_CONF} was not found.`));
    console.error(colors.dim("wb restore reads the restic repository, keys and password from it (set up by the fastr-backup install)."));
    Deno.exit(1);
  }

  let ids: string[];
  try {
    ids = await resolveTargets(store, targets);
  } catch (error) {
    console.error(colors.red(`Error: ${errorMessage(error)}`));
    Deno.exit(1);
  }
  if (options.into && ids.length !== 1) {
    console.error(colors.red("Error: --into restores one instance at a time"));
    Deno.exit(1);
  }

  console.log(colors.cyan(`Reading the backup...`));
  let filesSnaps: Snapshot[];
  try {
    filesSnaps = await listSnapshots("files");
  } catch (error) {
    console.error(colors.red(`Error: ${errorMessage(error)}`));
    Deno.exit(1);
  }

  const plans: RestorePlan[] = [];
  const skipped: string[] = [];
  const problems: string[] = [];
  for (const id of ids) {
    const source = await store.get(id);
    if (!source) {
      problems.push(`${id}: not found in config`);
      continue;
    }
    if (source.mode === "central" && ids.length > 1) {
      skipped.push(`${id}: central server, not covered`);
      continue;
    }
    try {
      plans.push(await planOne(store, source, options, filesSnaps, mountPath));
    } catch (error) {
      problems.push(`${id}: ${errorMessage(error)}`);
    }
  }

  console.log("");
  console.log(colors.cyan(
    options.into
      ? `Restore a copy of '${ids[0]}' as '${options.into}' (the live instance is not touched)`
      : `Restore in place: replace the data of ${ids.length === 1 ? `'${ids[0]}'` : `${ids.length} instances`} with the backup`,
  ));
  console.log("");
  if (plans.length > 0) {
    console.log(formatPlanTable(plans));
    console.log("");
  }
  if (skipped.length > 0) {
    console.log(colors.bold("Skipped:"));
    for (const s of skipped) console.log(colors.dim(`  ${s}`));
    console.log("");
  }
  if (problems.length > 0) {
    console.log(colors.bold(colors.red("Problems:")));
    for (const p of problems) console.log(colors.red(`  ${p}`));
    console.log("");
    console.error(colors.red("Error: Nothing was changed. Fix the problems above (or narrow the targets) and re-run."));
    Deno.exit(1);
  }
  if (plans.length === 0) {
    console.log(colors.yellow("Nothing to restore."));
    return;
  }

  // Space per volume: files plus an estimate of the loaded database
  const needByBase = new Map<string, number>();
  for (const p of plans) needByBase.set(p.basePath, (needByBase.get(p.basePath) ?? 0) + p.needBytes);
  let short = false;
  for (const [base, need] of needByBase) {
    let avail: number;
    try {
      avail = await availableBytes(base);
    } catch (error) {
      console.error(colors.red(`Error: ${errorMessage(error)}`));
      Deno.exit(1);
    }
    const spaceLine = `  Needs about ${size(need)} on ${base} (files + database, estimated)  |  Available: ${size(avail)}`;
    if (need >= avail) {
      console.log(colors.red(spaceLine));
      short = true;
    } else {
      console.log(colors.dim(spaceLine));
    }
  }
  if (short) {
    console.error(colors.red(
      `Error: Not enough space. Nothing was changed.${options.into && !options.skipCsvs ? " --skip-csvs leaves the results-package CSVs out; --volume puts the copy on another volume." : ""}`,
    ));
    Deno.exit(1);
  }
  console.log("");

  if (options.into) {
    console.log(colors.dim(
      options.isPublic
        ? `  Public address: https://${options.into}.${getConfig().domain} (DNS record found; --no-public skips this)`
        : "  Public address: none (--no-public)",
    ));
    console.log("");
  }
  if (options.inPlace) {
    console.log(colors.yellow("⚠️  Each instance keeps running while its backup is restored next to it, then is stopped,"));
    console.log(colors.yellow("   its live folder is renamed (kept, not deleted), and it starts on the restored data."));
    console.log(colors.yellow("   Anything saved after the backup time shown above will not be in the restored instance."));
    console.log("");
  }

  if (options.dryRun) {
    console.log(colors.green("✓ Dry run: nothing was changed."));
    return;
  }

  if (options.inPlace && !options.force) {
    const word = plans.length === 1 ? plans[0].source.id : "yes";
    console.log(colors.cyan(`Type "${word}" to replace the live data, or anything else to cancel:`));
    const confirmation = prompt("> ");
    if (confirmation !== word) {
      console.log(colors.green("✓ Restore cancelled"));
      return;
    }
  }

  const done: RestorePlan[] = [];
  for (const [i, plan] of plans.entries()) {
    console.log("");
    console.log(colors.bold(`[${i + 1}/${plans.length}] ${plan.mode === "into" ? `${plan.source.id} → ${plan.target.id}` : plan.source.id}`));
    const startedAt = Date.now();
    try {
      if (plan.mode === "into") {
        await restoreInto(store, plan);
      } else {
        await restoreInPlace(plan);
      }
    } catch (error) {
      console.error(colors.red(`✗ ${plan.target.id}: ${errorMessage(error)}`));
      console.log("");
      console.log(colors.bold(colors.red(`Stopped after ${done.length} of ${plans.length} instance(s).`)));
      if (done.length > 0) console.log(colors.green(`  Restored: ${done.map((d) => d.target.id).join(", ")}`));
      const rest = plans.slice(i + 1);
      if (rest.length > 0) console.log(colors.yellow(`  Not started (untouched): ${rest.map((r) => r.source.id).join(", ")}`));
      printAfterHints(done);
      Deno.exit(1);
    }
    done.push(plan);
    console.log(colors.green(`✓ ${plan.target.id} restored in ${Math.round((Date.now() - startedAt) / 1000)}s`));
  }

  console.log("");
  printAfterHints(done);
}

function printAfterHints(done: RestorePlan[]): void {
  const copies = done.filter((d) => d.mode === "into");
  const replaced = done.filter((d) => d.mode === "in-place" && d.asideDir);
  for (const c of copies) {
    if (c.isPublic) {
      console.log(`  Open it at https://${c.target.id}.${getConfig().domain}`);
      console.log(colors.dim(`  It has the users and permissions from the time of the backup.`));
      console.log(colors.dim(`  The copy is backed up nightly like any instance until it is removed.`));
      continue;
    }
    console.log(colors.dim(`  To open ${c.target.id} in a browser: create its DNS A record first, and don't look the name up`));
    console.log(colors.dim(`  before the record exists (a "not found" answer is cached for 30 minutes). Then:`));
    console.log(colors.dim(`    wb init-nginx ${c.target.id} && wb init-ssl ${c.target.id}`));
    console.log(colors.dim(`  The copy is backed up nightly like any instance until it is removed.`));
  }
  if (replaced.length > 0) {
    console.log(colors.dim("  The old data is kept. Its database folder makes the nightly backup report a problem,"));
    console.log(colors.dim("  so once the restored instance looks right, remove it:"));
    for (const r of replaced) console.log(colors.dim(`    rm -rf ${r.asideDir}`));
    console.log(colors.dim("  To go back to the old data instead:"));
    for (const r of replaced) {
      console.log(colors.dim(`    wb stop ${r.source.id} && mv ${r.finalDir} ${r.finalDir}.restored && mv ${r.asideDir} ${r.finalDir} && wb run ${r.source.id}`));
    }
  }
}
