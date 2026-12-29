import { execFile } from "child_process";
import { access, readdir, readFile } from "fs/promises";
import { promisify } from "util";
import { Client } from "ssh2";
import { isDemoMode, logDemoAction } from "./demoMode.js";
import { execRemoteCommand, shellEscape, type DockerTargetServer } from "./dockerCli.js";
import {
  SNAPSHOT_SECTION_MARKERS,
  isMonitoredMount,
  parseDfPosix,
  parseDiskstats,
  parseDmMap,
  parseProcMounts,
  splitSnapshotSections,
  type DfEntry,
  type RawDiskSnapshot,
} from "./diskStats.js";

const execFileAsync = promisify(execFile);

const DF_TIMEOUT_MS = 10_000;

// Read-only POSIX script that prints mounts, df usage, diskstats and the device-mapper map in one SSH round trip.
// `timeout` guards against df hanging on a stale network mount; the trailing `true` keeps the exit code at 0
// when df reports errors for individual mounts.
const DISK_SNAPSHOT_SCRIPT = [
  "cat /proc/mounts",
  `echo '${SNAPSHOT_SECTION_MARKERS.df}'`,
  `if command -v timeout >/dev/null 2>&1; then timeout ${DF_TIMEOUT_MS / 1000} df -P -k 2>/dev/null; else df -P -k 2>/dev/null; fi`,
  `echo '${SNAPSHOT_SECTION_MARKERS.diskstats}'`,
  "cat /proc/diskstats",
  `echo '${SNAPSHOT_SECTION_MARKERS.dm}'`,
  `for f in /sys/block/dm-*/dm/name; do [ -r "$f" ] && echo "$(basename "$(dirname "$(dirname "$f")")") $(cat "$f")"; done`,
  "true",
].join("; ");

function getHostFsRoot(): string {
  return (process.env.HOSTFS_ROOT || "/hostfs").replace(/\/+$/, "");
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readLocalDmMap(): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  let entries: string[] = [];
  try {
    entries = await readdir("/sys/block");
  } catch {
    return map;
  }

  for (const entry of entries.filter((name) => name.startsWith("dm-"))) {
    try {
      const mapperName = (await readFile(`/sys/block/${entry}/dm/name`, "utf-8")).trim();
      if (mapperName) {
        map[mapperName] = entry;
      }
    } catch {
      // Ignore unreadable device-mapper entries
    }
  }

  return map;
}

async function runLocalDf(paths: string[]): Promise<DfEntry[]> {
  try {
    const { stdout } = await execFileAsync("df", ["-P", "-k", ...paths], { timeout: DF_TIMEOUT_MS });
    return parseDfPosix(stdout.toString());
  } catch (err) {
    // df exits non-zero when a single mount fails but still prints the others
    const stdout = (err as { stdout?: string | Buffer }).stdout?.toString() || "";
    if (stdout) {
      return parseDfPosix(stdout);
    }
    throw new Error(`df failed: ${(err as Error).message}`);
  }
}

async function getLocalDiskSnapshot(): Promise<RawDiskSnapshot> {
  if (process.platform !== "linux") {
    throw new Error("Drive monitoring requires Linux");
  }

  const [diskstatsText, dmMap] = await Promise.all([
    readFile("/proc/diskstats", "utf-8"),
    readLocalDmMap(),
  ]);
  const diskstats = parseDiskstats(diskstatsText);
  const hostFsRoot = getHostFsRoot();
  const hostMountsPath = `${hostFsRoot}/proc/1/mounts`;

  // Opt-in host view: `/:/hostfs:ro,rslave` bind mount exposes the host's mount table and filesystems
  if (hostFsRoot && await pathExists(hostMountsPath)) {
    const mounts = parseProcMounts(await readFile(hostMountsPath, "utf-8")).filter(isMonitoredMount);
    const mountPoints = Array.from(new Set(mounts.map((mount) => mount.mountPoint)));
    const df = mountPoints.length
      ? await runLocalDf(mountPoints.map((mountPoint) => (mountPoint === "/" ? hostFsRoot : `${hostFsRoot}${mountPoint}`)))
      : [];

    return {
      source: "hostfs",
      takenAt: Date.now(),
      mounts,
      df: df.map((entry) => ({
        ...entry,
        mountPoint: entry.mountPoint === hostFsRoot
          ? "/"
          : entry.mountPoint.startsWith(`${hostFsRoot}/`)
            ? entry.mountPoint.slice(hostFsRoot.length)
            : entry.mountPoint,
      })),
      diskstats,
      dmMap,
    };
  }

  // Fallback: whatever filesystems the process can see (inside Docker: the bind-mounted volumes)
  const [mountsText, df] = await Promise.all([
    readFile("/proc/mounts", "utf-8"),
    runLocalDf([]),
  ]);

  return {
    source: "container",
    takenAt: Date.now(),
    mounts: parseProcMounts(mountsText),
    df,
    diskstats,
    dmMap,
  };
}

async function getRemoteDiskSnapshot(server: DockerTargetServer): Promise<RawDiskSnapshot> {
  const { stdout } = await execRemoteCommand(server, `sh -c ${shellEscape(DISK_SNAPSHOT_SCRIPT)}`);
  const sections = splitSnapshotSections(stdout);

  if (!sections.diskstats.trim()) {
    throw new Error("Drive monitoring requires a Linux host (/proc/diskstats not found)");
  }

  return {
    source: "ssh",
    takenAt: Date.now(),
    mounts: parseProcMounts(sections.mounts),
    df: parseDfPosix(sections.df),
    diskstats: parseDiskstats(sections.diskstats),
    dmMap: parseDmMap(sections.dm),
  };
}

/**
 * Collects a raw, read-only snapshot of mounted drives and block device counters.
 * Remote servers are queried over SSH; the local server reads /proc directly.
 */
export async function getDiskSnapshot(server?: DockerTargetServer): Promise<RawDiskSnapshot> {
  if (server && !server.isLocal) {
    return getRemoteDiskSnapshot(server);
  }

  return getLocalDiskSnapshot();
}

/**
 * Executes a restart/reboot command on a remote server via SSH using sudo.
 * The command is backgrounded with a small delay so that the SSH session
 * can close cleanly before the machine actually reboots.
 * Connection drops after the command is dispatched are treated as success
 * since the server is expected to go offline.
 */
async function execRemoteRestart(server: DockerTargetServer): Promise<void> {
  if (!server.host || !server.username) {
    throw new Error("Remote server host/username is missing");
  }

  if (!server.password) {
    throw new Error("Server password is required for sudo-based restart");
  }

  const conn = new Client();

  return new Promise((resolve, reject) => {
    let stderr = "";
    let settled = false;
    let commandDispatched = false;

    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      conn.end();

      // If the command was already sent and we get a connection error,
      // treat it as success — the server is rebooting as expected.
      if (error && commandDispatched) {
        resolve();
        return;
      }

      if (error) {
        reject(error);
        return;
      }
      resolve();
    };

    conn
      .on("ready", () => {
        // Use sudo -S to read password from stdin.
        // Background a delayed shutdown so SSH can return cleanly.
        const command = "sudo -S sh -c 'sleep 1 && shutdown -r now' &";

        conn.exec(command, (err, stream) => {
          if (err) {
            finish(err);
            return;
          }

          // Write the password to stdin for sudo -S
          stream.write(server.password + "\n");
          stream.end();
          commandDispatched = true;

          stream.stderr.on("data", (chunk: Buffer | string) => {
            const text = chunk.toString();
            // Ignore sudo password prompt and sudo-related messages
            if (!text.includes("[sudo]") && !text.includes("password for")) {
              stderr += text;
            }
          });

          stream.on("close", (code: number | null) => {
            // Exit code 0 or null (connection dropped) is fine
            if (code && code !== 0) {
              // Check if stderr contains actual errors vs sudo noise
              const relevantStderr = stderr.trim();
              if (relevantStderr) {
                finish(new Error(relevantStderr));
                return;
              }
            }
            finish();
          });
        });
      })
      .on("error", (error) => {
        finish(error as Error);
      })
      .connect({
        host: server.host,
        username: server.username,
        password: server.password || undefined,
        readyTimeout: 15_000,
      });
  });
}

export async function restartHost(server?: DockerTargetServer): Promise<void> {
  const targetDescription = server && !server.isLocal ? server.host : "local machine";
  const isRemote = server && !server.isLocal;
  
  if (isDemoMode()) {
    // For remote servers, log "linux" since we always use Linux shutdown commands via SSH
    // For local machine, log the actual process platform
    const platform = isRemote ? "linux" : process.platform;
    logDemoAction("restartHost", { platform, server: targetDescription });
    return;
  }
  
  // Handle remote server restart via SSH with sudo
  if (isRemote) {
    await execRemoteRestart(server);
    return;
  }

  //Debug only: If we somehow get here with a server object that is marked as local, treat it as a local restart. This allows us to log the correct platform in demo mode without needing separate logic.
  throw new Error(`Local Machine restart requested!!!`);
  
  // Handle local machine restart
  const platform = process.platform;

  if (platform === "win32") {
    await execFileAsync("shutdown", ["/r", "/t", "0"]);
    return;
  }

  if (platform === "linux" || platform === "darwin") {
    await execFileAsync("shutdown", ["-r", "now"]);
    return;
  }

  throw new Error(`Unsupported platform for host restart: ${platform}`);
}
