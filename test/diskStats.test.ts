import { describe, expect, it } from "vitest";
import {
  buildDriveSamples,
  computeIoRates,
  parseDfPosix,
  parseDiskstats,
  parseDmMap,
  parseProcMounts,
  resolveBlockDeviceName,
  splitSnapshotSections,
  type RawDiskSnapshot,
} from "../src/lib/diskStats.js";

const MOUNTS = [
  "/dev/sda2 / ext4 rw,relatime 0 0",
  "proc /proc proc rw,nosuid 0 0",
  "tmpfs /run tmpfs rw,nosuid 0 0",
  "/dev/sdb1 /mnt/media\\040disk ext4 rw 0 0",
  "/dev/sdb1 /srv/media-bind ext4 rw 0 0",
  "/dev/mapper/vg0-data /data xfs rw 0 0",
  "overlay /var/lib/docker/overlay2/abc/merged overlay rw 0 0",
  "mergerfs /mnt/pool fuse.mergerfs rw 0 0",
  "/dev/sda2 /etc/hosts ext4 rw 0 0",
].join("\n");

const DF = [
  "Filesystem     1024-blocks      Used Available Capacity Mounted on",
  "/dev/sda2           102400     51200     46080      53% /",
  "/dev/sdb1          1000000    950000     50000      95% /mnt/media disk",
  "/dev/sdb1          1000000    950000     50000      95% /srv/media-bind",
  "/dev/mapper/vg0-data 2000000 500000   1500000      25% /data",
  "mergerfs           3000000   1000000   2000000      34% /mnt/pool",
  "tmpfs               10240         0     10240       0% /run",
].join("\n");

function diskstatsLine(name: string, sectorsRead: number, sectorsWritten: number, ioTicks: number): string {
  return `   8       0 ${name} 100 0 ${sectorsRead} 50 200 0 ${sectorsWritten} 80 0 ${ioTicks} 130 0 0 0 0`;
}

function makeSnapshot(takenAt: number, counters: { sectorsRead: number; sectorsWritten: number; ioTicks: number }): RawDiskSnapshot {
  return {
    source: "ssh",
    takenAt,
    mounts: parseProcMounts(MOUNTS),
    df: parseDfPosix(DF),
    diskstats: parseDiskstats([
      diskstatsLine("sda", counters.sectorsRead, counters.sectorsWritten, counters.ioTicks),
      diskstatsLine("sda2", counters.sectorsRead, counters.sectorsWritten, counters.ioTicks),
      diskstatsLine("sdb1", 0, 0, 0),
      diskstatsLine("dm-0", 0, 0, 0),
    ].join("\n")),
    dmMap: parseDmMap("dm-0 vg0-data\n"),
  };
}

describe("diskStats parsers", () => {
  it("decodes octal escapes in /proc/mounts", () => {
    const mounts = parseProcMounts(MOUNTS);
    expect(mounts.find((mount) => mount.mountPoint === "/mnt/media disk")).toEqual({
      device: "/dev/sdb1",
      mountPoint: "/mnt/media disk",
      fsType: "ext4",
    });
  });

  it("parses df -P output including mount points with spaces", () => {
    const df = parseDfPosix(DF);
    expect(df).toHaveLength(6);
    expect(df[1]).toEqual({
      filesystem: "/dev/sdb1",
      totalBytes: 1000000 * 1024,
      usedBytes: 950000 * 1024,
      availableBytes: 50000 * 1024,
      mountPoint: "/mnt/media disk",
    });
  });

  it("parses diskstats counters and skips short lines", () => {
    const stats = parseDiskstats(`${diskstatsLine("nvme0n1", 10, 20, 30)}\n   8 1 sda1 1 2 3 4\n`);
    expect(Object.keys(stats)).toEqual(["nvme0n1"]);
    expect(stats.nvme0n1).toEqual({ name: "nvme0n1", sectorsRead: 10, sectorsWritten: 20, ioTicksMs: 30 });
  });

  it("splits the remote snapshot script output into sections", () => {
    const sections = splitSnapshotSections("m1\r\nm2\n@@DF\nd1\n@@DISKSTATS\ns1\n@@DM\ndm-0 vg\n");
    expect(sections.mounts).toBe("m1\nm2\n");
    expect(sections.df).toBe("d1\n");
    expect(sections.diskstats).toBe("s1\n");
    expect(sections.dm).toBe("dm-0 vg\n\n");
  });

  it("resolves block device names for partitions and device-mapper volumes", () => {
    const dmMap = { "vg0-data": "dm-0" };
    expect(resolveBlockDeviceName("/dev/sda2", dmMap)).toBe("sda2");
    expect(resolveBlockDeviceName("/dev/mapper/vg0-data", dmMap)).toBe("dm-0");
    expect(resolveBlockDeviceName("/dev/mapper/unknown", dmMap)).toBe("");
    expect(resolveBlockDeviceName("mergerfs", dmMap)).toBe("");
    expect(resolveBlockDeviceName("nas:/export", dmMap)).toBe("");
  });
});

describe("computeIoRates", () => {
  it("computes throughput and busy percentage from counter deltas", () => {
    const rates = computeIoRates(
      { name: "sda", sectorsRead: 0, sectorsWritten: 0, ioTicksMs: 0 },
      { name: "sda", sectorsRead: 20480, sectorsWritten: 40960, ioTicksMs: 5000 },
      10_000
    );
    expect(rates).toEqual({ readBps: 1024 * 1024, writeBps: 2 * 1024 * 1024, busyPct: 50 });
  });

  it("clamps busy percentage to 100", () => {
    const rates = computeIoRates(
      { name: "sda", sectorsRead: 0, sectorsWritten: 0, ioTicksMs: 0 },
      { name: "sda", sectorsRead: 0, sectorsWritten: 0, ioTicksMs: 12_000 },
      10_000
    );
    expect(rates?.busyPct).toBe(100);
  });

  it("returns null when counters reset or time did not advance", () => {
    const prev = { name: "sda", sectorsRead: 100, sectorsWritten: 100, ioTicksMs: 100 };
    expect(computeIoRates(prev, { ...prev, sectorsRead: 5 }, 10_000)).toBeNull();
    expect(computeIoRates(prev, prev, 0)).toBeNull();
    expect(computeIoRates(undefined, prev, 10_000)).toBeNull();
  });
});

describe("buildDriveSamples", () => {
  it("keeps real drives, drops pseudo filesystems and dedupes bind mounts", () => {
    const samples = buildDriveSamples(null, makeSnapshot(0, { sectorsRead: 0, sectorsWritten: 0, ioTicks: 0 }));

    expect(samples.map((sample) => sample.mountPoint)).toEqual(["/", "/data", "/mnt/media disk", "/mnt/pool"]);

    const media = samples.find((sample) => sample.mountPoint === "/mnt/media disk")!;
    expect(media.usedPct).toBeCloseTo(95, 5);
    expect(media.blockDevice).toBe("sdb1");

    const pool = samples.find((sample) => sample.mountPoint === "/mnt/pool")!;
    expect(pool.blockDevice).toBe("");
    expect(pool.io).toBeNull();

    expect(samples.find((sample) => sample.mountPoint === "/data")!.blockDevice).toBe("dm-0");
  });

  it("hides firmware partitions but keeps /boot and removable vfat drives", () => {
    const snapshot: RawDiskSnapshot = {
      source: "ssh",
      takenAt: 0,
      mounts: parseProcMounts([
        "/dev/sda1 /boot/efi vfat rw 0 0",
        "/dev/sda5 /efi vfat rw 0 0",
        "/dev/mmcblk0p1 /boot/firmware vfat rw 0 0",
        "/dev/sda2 /boot ext4 rw 0 0",
        "/dev/sdc1 /media/usb vfat rw 0 0",
      ].join("\n")),
      df: parseDfPosix([
        "/dev/sda1 524288 6144 518144 2% /boot/efi",
        "/dev/sda5 524288 6144 518144 2% /efi",
        "/dev/mmcblk0p1 524288 60000 464288 12% /boot/firmware",
        "/dev/sda2 1000000 900000 100000 90% /boot",
        "/dev/sdc1 32000000 1000000 31000000 4% /media/usb",
      ].join("\n")),
      diskstats: {},
      dmMap: {},
    };

    expect(buildDriveSamples(null, snapshot).map((sample) => sample.mountPoint)).toEqual(["/boot", "/media/usb"]);
  });

  it("prefers / over other mount points of the same device", () => {
    const samples = buildDriveSamples(null, makeSnapshot(0, { sectorsRead: 0, sectorsWritten: 0, ioTicks: 0 }));
    expect(samples.filter((sample) => sample.device === "/dev/sda2").map((sample) => sample.mountPoint)).toEqual(["/"]);
  });

  it("computes IO rates once a previous snapshot is available", () => {
    const prev = makeSnapshot(0, { sectorsRead: 0, sectorsWritten: 0, ioTicks: 0 });
    const curr = makeSnapshot(10_000, { sectorsRead: 20480, sectorsWritten: 0, ioTicks: 9000 });

    const root = buildDriveSamples(prev, curr).find((sample) => sample.mountPoint === "/")!;
    expect(root.io).toEqual({ readBps: 1024 * 1024, writeBps: 0, busyPct: 90 });
  });
});
