import { execFile } from "child_process";
import { promisify } from "util";
import { Client } from "ssh2";
import { isDemoMode, logDemoAction } from "./demoMode.js";
import type { ComposeServiceUpdatePlan } from "./routerHelpers.js";

const execFileAsync = promisify(execFile);

const CONTAINER_ID_OR_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export type DockerTargetServer = {
  isLocal: boolean;
  host: string;
  username: string;
  password: string;
};

export interface DockerContainer {
  Command: string;
  CreatedAt: string;
  ID: string;
  Image: string;
  Labels: string;
  LocalVolumes: string;
  Mounts: string;
  Names: string;
  Networks: string;
  Ports: string;
  RunningFor: string;
  Size: string;
  State: string;
  Status: string;
  [key: string]: string;
}

export interface DockerContainerStat {
  BlockIO: string;
  CPUPerc: string;
  Container: string;
  ID: string;
  MemPerc: string;
  MemUsage: string;
  Name: string;
  NetIO: string;
  PIDs: string;
  [key: string]: string;
}

export interface DockerHostInfo {
  NCPU?: number;
  MemTotal?: number;
  [key: string]: unknown;
}

export function shouldUseSshDocker(server?: DockerTargetServer): boolean {
  return Boolean(server && !server.isLocal);
}

async function execDocker(args: string[], server?: DockerTargetServer, options?: { cwd?: string }): Promise<string> {
  const useRemote = shouldUseSshDocker(server);

  try {
    const result = useRemote
      ? await execRemoteDocker(args, server!, options)
      : await execFileAsync("docker", args, options?.cwd ? { cwd: options.cwd } : undefined);

    return result.stdout.toString();
  } catch (err) {
    const error = err as Error & { stderr?: string };
    throw new Error(error.stderr || error.message);
  }
}

async function execRemoteDocker(
  args: string[],
  server: DockerTargetServer,
  options?: { cwd?: string }
): Promise<{ stdout: string; stderr: string }> {
  const dockerCommand = ["docker", ...args.map((arg) => shellEscape(arg))].join(" ");
  const command = options?.cwd
    ? `cd ${shellEscape(options.cwd)} && ${dockerCommand}`
    : dockerCommand;

  return execRemoteCommand(server, command);
}

export function shellEscape(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Runs a shell command on a remote server over SSH and collects its output.
 * Rejects when the command exits with a non-zero code.
 */
export async function execRemoteCommand(
  server: DockerTargetServer,
  command: string
): Promise<{ stdout: string; stderr: string }> {
  if (!server.host || !server.username) {
    throw new Error("Remote server host/username is missing");
  }

  const conn = new Client();

  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      conn.end();
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    };

    conn
      .on("ready", () => {
        conn.exec(command, (err, stream) => {
          if (err) {
            finish(err);
            return;
          }

          stream.on("data", (chunk: Buffer | string) => {
            stdout += chunk.toString();
          });

          stream.stderr.on("data", (chunk: Buffer | string) => {
            stderr += chunk.toString();
          });

          stream.on("close", (code: number | null) => {
            if (code && code !== 0) {
              finish(new Error(stderr || `Remote command failed with exit code ${code}`));
              return;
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

export async function listRunningContainers(server?: DockerTargetServer): Promise<DockerContainer[]> {
  const out = await execDocker(["ps", "-a", "--format", "{{json .}}"], server);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as DockerContainer);
}

export async function listContainerStats(server?: DockerTargetServer): Promise<DockerContainerStat[]> {
  const out = await execDocker(["stats", "--no-stream", "--format", "{{json .}}"], server);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as DockerContainerStat);
}

export async function getDockerHostInfo(server?: DockerTargetServer): Promise<DockerHostInfo> {
  const out = await execDocker(["info", "--format", "{{json .}}"], server);
  return JSON.parse(out) as DockerHostInfo;
}

export async function restartContainer(containerIdOrName: string, server?: DockerTargetServer): Promise<void> {
  if (!CONTAINER_ID_OR_NAME_PATTERN.test(containerIdOrName)) {
    throw new Error("Invalid container identifier.");
  }
  
  if (isDemoMode()) {
    logDemoAction("restartContainer", { container: containerIdOrName, server: server?.host || "local" });
    return;
  }
  
  await execDocker(["restart", containerIdOrName], server);
}

export async function startContainer(containerIdOrName: string, server?: DockerTargetServer): Promise<void> {
  if (!CONTAINER_ID_OR_NAME_PATTERN.test(containerIdOrName)) {
    throw new Error("Invalid container identifier.");
  }
  
  if (isDemoMode()) {
    logDemoAction("startContainer", { container: containerIdOrName, server: server?.host || "local" });
    return;
  }
  
  await execDocker(["start", containerIdOrName], server);
}

export async function stopContainer(containerIdOrName: string, server?: DockerTargetServer): Promise<void> {
  if (!CONTAINER_ID_OR_NAME_PATTERN.test(containerIdOrName)) {
    throw new Error("Invalid container identifier.");
  }
  
  if (isDemoMode()) {
    logDemoAction("stopContainer", { container: containerIdOrName, server: server?.host || "local" });
    return;
  }
  
  await execDocker(["stop", containerIdOrName], server);
}

export async function removeContainer(containerIdOrName: string, server?: DockerTargetServer): Promise<void> {
  if (!CONTAINER_ID_OR_NAME_PATTERN.test(containerIdOrName)) {
    throw new Error("Invalid container identifier.");
  }
  
  if (isDemoMode()) {
    logDemoAction("removeContainer", { container: containerIdOrName, server: server?.host || "local" });
    return;
  }
  
  await execDocker(["rm", containerIdOrName], server);
}

function validateComposeServiceUpdatePlan(update: ComposeServiceUpdatePlan): void {
  if (!update.projectName.trim() || !update.workingDir.trim() || !update.configFiles.length || !update.services.length) {
    throw new Error("Invalid compose update plan.");
  }

  for (const service of update.services) {
    if (!CONTAINER_ID_OR_NAME_PATTERN.test(service)) {
      throw new Error("Invalid compose service identifier.");
    }
  }
}

export async function updateComposeServices(
  updates: ComposeServiceUpdatePlan[],
  server?: DockerTargetServer
): Promise<void> {
  if (!updates.length) {
    return;
  }

  for (const update of updates) {
    validateComposeServiceUpdatePlan(update);

    if (isDemoMode()) {
      logDemoAction("updateComposeServices", {
        project: update.projectName,
        workingDir: update.workingDir,
        configFiles: update.configFiles,
        services: update.services,
        server: server?.host || "local",
      });
      continue;
    }

    const composeFileArgs = update.configFiles.flatMap((configFile) => ["-f", configFile]);
    const baseArgs = ["compose", "-p", update.projectName, ...composeFileArgs];

    await execDocker([...baseArgs, "pull", ...update.services], server, { cwd: update.workingDir });
    await execDocker(
      [...baseArgs, "up", "-d", "--no-deps", "--force-recreate", ...update.services],
      server,
      { cwd: update.workingDir }
    );
  }
}








