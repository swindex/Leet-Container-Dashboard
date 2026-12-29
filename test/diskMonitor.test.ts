import { afterEach, describe, expect, it, vi } from "vitest";
import { createDiskMonitor, DISK_IDLE_SAMPLE_INTERVAL_MS, DISK_SAMPLE_INTERVAL_MS, type DiskMonitorSettings, type MonitoredServer } from "../src/lib/diskMonitor.js";
import type { RawDiskSnapshot } from "../src/lib/diskStats.js";

const SERVER: MonitoredServer = {
  id: "remote-1",
  host: "nas.local",
  username: "admin",
  password: "secret",
  isLocal: false,
  enabled: true,
};

const SETTINGS: DiskMonitorSettings = {
  showDiskMonitoring: true,
  diskIoBusyWarnPercent: 80,
  diskThroughputWarnMBps: 0,
  diskSpaceWarnPercent: 90,
};

type FakeDisk = {
  busyPct: number;
  bytesPerSecond: number;
  usedPct: number;
};

type HarnessOptions = {
  // Drive the monitor's own interval with vitest fake timers instead of calling tick() manually
  timerDriven?: boolean;
  isViewerActive?: () => boolean;
};

/**
 * Builds a monitor whose snapshots advance a single /dev/sda1 counter set according to `disk`,
 * using a fake clock so hours of history can be simulated instantly.
 */
function createHarness(disk: FakeDisk, options: HarnessOptions = {}) {
  let manualTime = Date.UTC(2026, 0, 1, 0, 0, 0);
  const clock = () => (options.timerDriven ? Date.now() : manualTime);
  let sectors = 0;
  let ioTicks = 0;
  let lastTakenAt = clock();
  let snapshotCalls = 0;

  const getDiskSnapshot = async (): Promise<RawDiskSnapshot> => {
    snapshotCalls += 1;
    const currentTime = clock();
    const elapsedMs = currentTime - lastTakenAt;
    sectors += Math.round((disk.bytesPerSecond * elapsedMs) / 1000 / 512);
    ioTicks += Math.round((disk.busyPct / 100) * elapsedMs);
    lastTakenAt = currentTime;

    const totalKb = 1_000_000;
    const usedKb = Math.round(totalKb * (disk.usedPct / 100));

    return {
      source: "ssh",
      takenAt: currentTime,
      mounts: [{ device: "/dev/sda1", mountPoint: "/mnt/data", fsType: "ext4" }],
      df: [{
        filesystem: "/dev/sda1",
        totalBytes: totalKb * 1024,
        usedBytes: usedKb * 1024,
        availableBytes: (totalKb - usedKb) * 1024,
        mountPoint: "/mnt/data",
      }],
      diskstats: { sda1: { name: "sda1", sectorsRead: sectors, sectorsWritten: 0, ioTicksMs: ioTicks } },
      dmMap: {},
    };
  };

  const monitor = createDiskMonitor({
    getDiskSnapshot,
    listServers: async () => [SERVER],
    getSettings: async () => SETTINGS,
    now: clock,
    isViewerActive: options.isViewerActive,
    autoStart: Boolean(options.timerDriven),
  });

  async function runFor(minutes: number) {
    const samples = Math.round((minutes * 60_000) / DISK_SAMPLE_INTERVAL_MS);
    for (let i = 0; i < samples; i += 1) {
      manualTime += DISK_SAMPLE_INTERVAL_MS;
      await monitor.tick();
    }
  }

  return { monitor, disk, runFor, sampleFirst: () => monitor.tick(), snapshotCalls: () => snapshotCalls };
}

describe("disk monitor", () => {
  it("reports collecting state before the first sample and drive data after it", async () => {
    const { monitor, sampleFirst } = createHarness({ busyPct: 10, bytesPerSecond: 0, usedPct: 50 });

    expect(monitor.hasSample(SERVER.id)).toBe(false);
    expect(monitor.getDiskMetrics(SERVER.id, SETTINGS)).toMatchObject({ available: false, reason: "Collecting drive metrics..." });

    await sampleFirst();
    const metrics = monitor.getDiskMetrics(SERVER.id, SETTINGS);
    expect(metrics.available).toBe(true);
    expect(metrics.source).toBe("ssh");
    expect(metrics.drives).toHaveLength(1);
    expect(metrics.drives[0]).toMatchObject({ mountPoint: "/mnt/data", usedPctLabel: "50.0%", busyPct: "...", ioAvailable: true });
  });

  it("warns for the 5 minute window only after enough history and keeps quiet for longer windows", async () => {
    const { monitor, sampleFirst, runFor } = createHarness({ busyPct: 95, bytesPerSecond: 0, usedPct: 40 });
    await sampleFirst();

    await runFor(3);
    expect(monitor.getDiskMetrics(SERVER.id, SETTINGS).warnings).toEqual([]);

    await runFor(3);
    const metrics = monitor.getDiskMetrics(SERVER.id, SETTINGS);
    expect(metrics.drives[0].busyPct).toBe("95%");
    expect(metrics.warnings).toHaveLength(1);
    expect(metrics.warnings[0]).toMatchObject({ mountPoint: "/mnt/data", metric: "busy", window: "5m", value: "95%" });
  });

  it("reports the longest window that exceeds the threshold", async () => {
    const { monitor, sampleFirst, runFor } = createHarness({ busyPct: 90, bytesPerSecond: 0, usedPct: 40 });
    await sampleFirst();
    await runFor(65);

    const busyWarnings = monitor.getDiskMetrics(SERVER.id, SETTINGS).warnings.filter((warning) => warning.metric === "busy");
    expect(busyWarnings).toHaveLength(1);
    expect(busyWarnings[0].window).toBe("1h");
  });

  it("does not warn on the 1 hour window when only the last few minutes were busy", async () => {
    const harness = createHarness({ busyPct: 5, bytesPerSecond: 0, usedPct: 40 });
    await harness.sampleFirst();
    await harness.runFor(60);

    harness.disk.busyPct = 100;
    await harness.runFor(6);

    const busyWarnings = harness.monitor.getDiskMetrics(SERVER.id, SETTINGS).warnings.filter((warning) => warning.metric === "busy");
    expect(busyWarnings).toHaveLength(1);
    expect(busyWarnings[0].window).toBe("5m");
  });

  it("warns on sustained throughput only when the threshold is enabled", async () => {
    const { monitor, sampleFirst, runFor } = createHarness({ busyPct: 10, bytesPerSecond: 300_000_000, usedPct: 40 });
    await sampleFirst();
    await runFor(6);

    expect(monitor.getDiskMetrics(SERVER.id, SETTINGS).warnings).toEqual([]);

    const withThroughput = { ...SETTINGS, diskThroughputWarnMBps: 200 };
    const warnings = monitor.getDiskMetrics(SERVER.id, withThroughput).warnings;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ metric: "throughput", window: "5m", threshold: "200 MB/s" });
  });

  it("warns immediately when a drive is above the space threshold", async () => {
    const { monitor, sampleFirst } = createHarness({ busyPct: 0, bytesPerSecond: 0, usedPct: 95 });
    await sampleFirst();

    const warnings = monitor.getDiskMetrics(SERVER.id, SETTINGS).warnings;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ metric: "space", window: null, value: "95%", threshold: "90%" });
  });

  it("evaluates the 24 hour window once a full day of history exists", async () => {
    const { monitor, sampleFirst, runFor } = createHarness({ busyPct: 90, bytesPerSecond: 0, usedPct: 40 });
    await sampleFirst();
    await runFor(25 * 60);

    const busyWarnings = monitor.getDiskMetrics(SERVER.id, SETTINGS).warnings.filter((warning) => warning.metric === "busy");
    expect(busyWarnings[0].window).toBe("24h");
  });

  it("surfaces collection errors and skips sampling when disabled", async () => {
    let calls = 0;
    const monitor = createDiskMonitor({
      getDiskSnapshot: async () => {
        calls += 1;
        throw new Error("Drive monitoring requires Linux");
      },
      listServers: async () => [SERVER],
      getSettings: async () => ({ ...SETTINGS, showDiskMonitoring: false }),
      autoStart: false,
    });

    await monitor.tick();
    expect(calls).toBe(0);

    await monitor.sampleNow(SERVER);
    expect(calls).toBe(1);
    expect(monitor.getDiskMetrics(SERVER.id, SETTINGS)).toMatchObject({ available: false, reason: "Drive monitoring requires Linux" });
    expect(monitor.getDiskMetrics(SERVER.id, { ...SETTINGS, showDiskMonitoring: false }).reason).toBe("Drive monitoring is disabled");
  });

  describe("background sampling rate", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("samples every tick while viewed and slows down while idle", async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1, 0, 0, 0) });
      let viewing = true;
      const { monitor, snapshotCalls } = createHarness(
        { busyPct: 10, bytesPerSecond: 0, usedPct: 40 },
        { timerDriven: true, isViewerActive: () => viewing }
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(snapshotCalls()).toBe(1);

      await vi.advanceTimersByTimeAsync(4 * DISK_SAMPLE_INTERVAL_MS);
      expect(snapshotCalls()).toBe(5);

      viewing = false;
      await vi.advanceTimersByTimeAsync(2 * DISK_IDLE_SAMPLE_INTERVAL_MS);
      expect(snapshotCalls()).toBe(7);

      viewing = true;
      await vi.advanceTimersByTimeAsync(DISK_SAMPLE_INTERVAL_MS);
      expect(snapshotCalls()).toBe(8);

      monitor.stop();
    });

    it("keeps enough history at the idle rate to evaluate the 1 hour window", async () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 1, 0, 0, 0) });
      const { monitor } = createHarness(
        { busyPct: 90, bytesPerSecond: 0, usedPct: 40 },
        { timerDriven: true, isViewerActive: () => false }
      );

      await vi.advanceTimersByTimeAsync(65 * 60_000);
      monitor.stop();

      const busyWarnings = monitor.getDiskMetrics(SERVER.id, SETTINGS).warnings.filter((warning) => warning.metric === "busy");
      expect(busyWarnings).toHaveLength(1);
      expect(busyWarnings[0].window).toBe("1h");
    });
  });
});
