import type { DockerTargetServer } from "./dockerCli.js";
import type { DashboardSettings } from "./dashboardSettings.js";
import { buildDriveSamples, type DiskSnapshotSource, type DriveSample, type RawDiskSnapshot } from "./diskStats.js";
import { formatBytes, formatBytesPerSecond } from "./routerHelpers.js";

export const DISK_SAMPLE_INTERVAL_MS = 15_000;
// With no one viewing the UI, sample just often enough that every minute bucket still gets data,
// so the 1h/24h coverage checks keep passing (must stay under a minute)
export const DISK_IDLE_SAMPLE_INTERVAL_MS = 45_000;
const MINUTE_MS = 60_000;
const HISTORY_MINUTES = 24 * 60;
// A window is only evaluated once this share of its minutes has IO data (e.g. 24h needs ~21.6h of history)
const MIN_WINDOW_COVERAGE = 0.9;

export const DISK_WARNING_WINDOWS = [
  { key: "5m", label: "5 min", minutes: 5 },
  { key: "1h", label: "1 hour", minutes: 60 },
  { key: "24h", label: "24 hours", minutes: HISTORY_MINUTES },
] as const;

export type DiskWarningWindow = (typeof DISK_WARNING_WINDOWS)[number]["key"];
export type DiskWarningMetric = "busy" | "throughput" | "space";

export type DiskMonitorSettings = Pick<
  DashboardSettings,
  "showDiskMonitoring" | "diskIoBusyWarnPercent" | "diskThroughputWarnMBps" | "diskSpaceWarnPercent"
>;

export type MonitoredServer = DockerTargetServer & { id: string; enabled: boolean };

export type DiskWarning = {
  mountPoint: string;
  metric: DiskWarningMetric;
  window: DiskWarningWindow | null;
  value: string;
  threshold: string;
  message: string;
};

export type DashboardDrive = {
  mountPoint: string;
  device: string;
  fsType: string;
  total: string;
  used: string;
  free: string;
  usedPct: number;
  usedPctLabel: string;
  ioAvailable: boolean;
  readRate: string;
  writeRate: string;
  busyPct: string;
  warnings: DiskWarning[];
};

export type DashboardDiskMetrics = {
  enabled: boolean;
  available: boolean;
  source: DiskSnapshotSource | "";
  reason: string;
  sampledAgoSeconds: number | null;
  spaceWarnPercent: number;
  drives: DashboardDrive[];
  warnings: DiskWarning[];
};

type MinuteBucket = {
  minute: number;
  ioCount: number;
  sumBusy: number;
  sumThroughput: number;
};

type ServerDiskState = {
  host: string;
  inFlight: boolean;
  previous: RawDiskSnapshot | null;
  drives: DriveSample[];
  history: Map<string, MinuteBucket[]>;
  lastSampledAt: number | null;
  lastError: string;
  source: DiskSnapshotSource | "";
};

export type DiskMonitorDeps = {
  getDiskSnapshot: (server?: DockerTargetServer) => Promise<RawDiskSnapshot>;
  listServers: () => Promise<MonitoredServer[]>;
  getSettings: () => Promise<DiskMonitorSettings>;
  // Background ticks drop to DISK_IDLE_SAMPLE_INTERVAL_MS while this returns false
  isViewerActive?: () => boolean;
  now?: () => number;
  autoStart?: boolean;
};

export type DiskMonitor = {
  sampleNow: (server: MonitoredServer) => Promise<void>;
  tick: () => Promise<void>;
  getDiskMetrics: (serverId: string, settings: DiskMonitorSettings) => DashboardDiskMetrics;
  // True once a sample for the server exists, is running, or has failed
  hasSample: (serverId: string) => boolean;
  stop: () => void;
};

function createEmptyState(host: string): ServerDiskState {
  return {
    host,
    inFlight: false,
    previous: null,
    drives: [],
    history: new Map(),
    lastSampledAt: null,
    lastError: "",
    source: "",
  };
}

function recordIoSample(state: ServerDiskState, drives: DriveSample[], now: number): void {
  const minute = Math.floor(now / MINUTE_MS);
  const oldestMinute = minute - HISTORY_MINUTES;
  const activeMountPoints = new Set(drives.map((drive) => drive.mountPoint));

  for (const drive of drives) {
    if (!drive.io) {
      continue;
    }

    const buckets = state.history.get(drive.mountPoint) ?? [];
    let bucket = buckets[buckets.length - 1];
    if (!bucket || bucket.minute !== minute) {
      bucket = { minute, ioCount: 0, sumBusy: 0, sumThroughput: 0 };
      buckets.push(bucket);
    }

    bucket.ioCount += 1;
    bucket.sumBusy += drive.io.busyPct;
    bucket.sumThroughput += drive.io.readBps + drive.io.writeBps;

    while (buckets.length && buckets[0].minute <= oldestMinute) {
      buckets.shift();
    }
    state.history.set(drive.mountPoint, buckets);
  }

  for (const mountPoint of state.history.keys()) {
    if (!activeMountPoints.has(mountPoint)) {
      state.history.delete(mountPoint);
    }
  }
}

type WindowAverage = { avgBusy: number; avgThroughput: number };

/** Returns sample-weighted averages for the window, or null when there is not enough history yet. */
function averageOverWindow(buckets: MinuteBucket[], windowMinutes: number, now: number): WindowAverage | null {
  const currentMinute = Math.floor(now / MINUTE_MS);
  const inWindow = buckets.filter((bucket) => bucket.minute > currentMinute - windowMinutes);

  if (inWindow.length < Math.ceil(windowMinutes * MIN_WINDOW_COVERAGE)) {
    return null;
  }

  const totals = inWindow.reduce(
    (acc, bucket) => ({
      count: acc.count + bucket.ioCount,
      busy: acc.busy + bucket.sumBusy,
      throughput: acc.throughput + bucket.sumThroughput,
    }),
    { count: 0, busy: 0, throughput: 0 }
  );

  if (!totals.count) {
    return null;
  }

  return { avgBusy: totals.busy / totals.count, avgThroughput: totals.throughput / totals.count };
}

function evaluateDriveWarnings(
  drive: DriveSample,
  buckets: MinuteBucket[],
  settings: DiskMonitorSettings,
  now: number
): DiskWarning[] {
  const warnings: DiskWarning[] = [];
  const throughputThresholdBps = settings.diskThroughputWarnMBps * 1_000_000;

  // Report only the longest window that exceeds the threshold - it is the most significant one
  let busyWarning: DiskWarning | null = null;
  let throughputWarning: DiskWarning | null = null;

  for (const window of DISK_WARNING_WINDOWS) {
    const average = averageOverWindow(buckets, window.minutes, now);
    if (!average) {
      continue;
    }

    if (average.avgBusy >= settings.diskIoBusyWarnPercent) {
      busyWarning = {
        mountPoint: drive.mountPoint,
        metric: "busy",
        window: window.key,
        value: `${average.avgBusy.toFixed(0)}%`,
        threshold: `${settings.diskIoBusyWarnPercent}%`,
        message: `IO busy averaged ${average.avgBusy.toFixed(0)}% over the last ${window.label} (threshold ${settings.diskIoBusyWarnPercent}%)`,
      };
    }

    if (throughputThresholdBps > 0 && average.avgThroughput >= throughputThresholdBps) {
      throughputWarning = {
        mountPoint: drive.mountPoint,
        metric: "throughput",
        window: window.key,
        value: formatBytesPerSecond(average.avgThroughput),
        threshold: `${settings.diskThroughputWarnMBps} MB/s`,
        message: `Read+write averaged ${formatBytesPerSecond(average.avgThroughput)} over the last ${window.label} (threshold ${settings.diskThroughputWarnMBps} MB/s)`,
      };
    }
  }

  if (busyWarning) {
    warnings.push(busyWarning);
  }
  if (throughputWarning) {
    warnings.push(throughputWarning);
  }

  if (drive.usedPct >= settings.diskSpaceWarnPercent) {
    warnings.push({
      mountPoint: drive.mountPoint,
      metric: "space",
      window: null,
      value: `${drive.usedPct.toFixed(0)}%`,
      threshold: `${settings.diskSpaceWarnPercent}%`,
      message: `${drive.usedPct.toFixed(0)}% full, ${formatBytes(drive.availableBytes)} free (threshold ${settings.diskSpaceWarnPercent}%)`,
    });
  }

  return warnings;
}

function createUnavailableDiskMetrics(settings: DiskMonitorSettings, reason: string, source: DiskSnapshotSource | "" = ""): DashboardDiskMetrics {
  return {
    enabled: settings.showDiskMonitoring,
    available: false,
    source,
    reason,
    sampledAgoSeconds: null,
    spaceWarnPercent: settings.diskSpaceWarnPercent,
    drives: [],
    warnings: [],
  };
}

export function createDiskMonitor(deps: DiskMonitorDeps): DiskMonitor {
  const now = deps.now ?? Date.now;
  const isViewerActive = deps.isViewerActive ?? (() => true);
  const states = new Map<string, ServerDiskState>();
  let timer: ReturnType<typeof setInterval> | null = null;

  async function sampleNow(server: MonitoredServer): Promise<void> {
    let state = states.get(server.id);
    // Reset history when a server entry is re-pointed at another host
    if (!state || state.host !== server.host) {
      state = createEmptyState(server.host);
      states.set(server.id, state);
    }

    if (state.inFlight) {
      return;
    }
    state.inFlight = true;

    try {
      const snapshot = await deps.getDiskSnapshot(server);
      const drives = buildDriveSamples(state.previous, snapshot);
      const sampledAt = now();

      state.previous = snapshot;
      state.drives = drives;
      state.source = snapshot.source;
      state.lastSampledAt = sampledAt;
      state.lastError = "";
      recordIoSample(state, drives, sampledAt);
    } catch (error) {
      // Drop the previous snapshot so the next rate is not computed across the failure gap
      state.previous = null;
      state.drives = [];
      state.lastError = (error as Error).message || "Failed to collect drive metrics";
    } finally {
      state.inFlight = false;
    }
  }

  async function tick(): Promise<void> {
    try {
      const settings = await deps.getSettings();
      if (!settings.showDiskMonitoring) {
        states.clear();
        return;
      }

      const servers = await deps.listServers();
      const knownIds = new Set(servers.map((server) => server.id));
      for (const serverId of states.keys()) {
        if (!knownIds.has(serverId)) {
          states.delete(serverId);
        }
      }

      await Promise.all(servers.filter((server) => server.enabled).map((server) => sampleNow(server)));
    } catch (error) {
      console.warn("[DiskMonitor] Sampling failed:", (error as Error).message);
    }
  }

  function getDiskMetrics(serverId: string, settings: DiskMonitorSettings): DashboardDiskMetrics {
    if (!settings.showDiskMonitoring) {
      return createUnavailableDiskMetrics(settings, "Drive monitoring is disabled");
    }

    const state = states.get(serverId);
    if (!state || (state.lastSampledAt === null && !state.lastError)) {
      return createUnavailableDiskMetrics(settings, "Collecting drive metrics...");
    }

    if (state.lastError) {
      return createUnavailableDiskMetrics(settings, state.lastError, state.source);
    }

    if (!state.drives.length) {
      return createUnavailableDiskMetrics(settings, "No mounted drives found", state.source);
    }

    const currentTime = now();
    const drives = state.drives.map((drive): DashboardDrive => {
      const warnings = evaluateDriveWarnings(drive, state.history.get(drive.mountPoint) ?? [], settings, currentTime);
      const ioAvailable = Boolean(drive.blockDevice);

      return {
        mountPoint: drive.mountPoint,
        device: drive.device,
        fsType: drive.fsType,
        total: formatBytes(drive.totalBytes),
        used: formatBytes(drive.usedBytes),
        free: formatBytes(drive.availableBytes),
        usedPct: Number(drive.usedPct.toFixed(1)),
        usedPctLabel: `${drive.usedPct.toFixed(1)}%`,
        ioAvailable,
        readRate: drive.io ? formatBytesPerSecond(drive.io.readBps) : ioAvailable ? "..." : "n/a",
        writeRate: drive.io ? formatBytesPerSecond(drive.io.writeBps) : ioAvailable ? "..." : "n/a",
        busyPct: drive.io ? `${drive.io.busyPct.toFixed(0)}%` : ioAvailable ? "..." : "n/a",
        warnings,
      };
    });

    return {
      enabled: true,
      available: true,
      source: state.source,
      reason: "",
      sampledAgoSeconds: state.lastSampledAt === null ? null : Math.max(0, Math.round((currentTime - state.lastSampledAt) / 1000)),
      spaceWarnPercent: settings.diskSpaceWarnPercent,
      drives,
      warnings: drives.flatMap((drive) => drive.warnings),
    };
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  if (deps.autoStart !== false) {
    // Count timer ticks rather than compare timestamps so timer jitter cannot stretch the idle gap past a minute
    const idleTickStride = Math.round(DISK_IDLE_SAMPLE_INTERVAL_MS / DISK_SAMPLE_INTERVAL_MS);
    let ticksSinceSample = 0;
    void tick();
    timer = setInterval(() => {
      ticksSinceSample += 1;
      if (!isViewerActive() && ticksSinceSample < idleTickStride) {
        return;
      }
      ticksSinceSample = 0;
      void tick();
    }, DISK_SAMPLE_INTERVAL_MS);
    timer.unref?.();
  }

  function hasSample(serverId: string): boolean {
    const state = states.get(serverId);
    return Boolean(state && (state.inFlight || state.lastSampledAt !== null || state.lastError));
  }

  return { sampleNow, tick, getDiskMetrics, hasSample, stop };
}
