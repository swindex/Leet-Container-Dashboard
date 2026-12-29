/**
 * Pure parsing and calculation helpers for drive monitoring.
 * No I/O here - collectors live in systemCli.ts, sampling/history in diskMonitor.ts.
 */

export type DiskSnapshotSource = "ssh" | "hostfs" | "container";

export type MountEntry = {
  device: string;
  mountPoint: string;
  fsType: string;
};

export type DfEntry = {
  filesystem: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  mountPoint: string;
};

export type DiskstatsEntry = {
  name: string;
  sectorsRead: number;
  sectorsWritten: number;
  ioTicksMs: number;
};

export type RawDiskSnapshot = {
  source: DiskSnapshotSource;
  takenAt: number;
  mounts: MountEntry[];
  df: DfEntry[];
  diskstats: Record<string, DiskstatsEntry>;
  // device-mapper name (e.g. "vg0-data") -> kernel name (e.g. "dm-0")
  dmMap: Record<string, string>;
};

export type DriveIoRates = {
  readBps: number;
  writeBps: number;
  busyPct: number;
};

export type DriveSample = {
  mountPoint: string;
  device: string;
  fsType: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPct: number;
  // Kernel block device name used for IO stats; empty when the filesystem has no block device (NFS, mergerfs, ZFS)
  blockDevice: string;
  // null until two samples are available, or when counters reset between samples
  io: DriveIoRates | null;
};

const SECTOR_BYTES = 512;

const REAL_FILESYSTEM_TYPES = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "bcachefs",
  "zfs",
  "f2fs",
  "jfs",
  "reiserfs",
  "ntfs",
  "ntfs3",
  "fuseblk",
  "vfat",
  "exfat",
  "hfsplus",
  "nfs",
  "nfs4",
  "cifs",
  "smb3",
  "fuse.mergerfs",
  "fuse.shfs",
]);

const EXCLUDED_MOUNT_PREFIXES = [
  "/proc",
  "/sys",
  "/dev",
  "/run",
  "/snap",
  "/etc",
  // Firmware/bootloader partitions: tiny, static and often near-full by design. /boot itself stays visible.
  "/boot/efi",
  "/efi",
  "/boot/firmware",
  "/var/lib/docker",
  "/var/lib/containerd",
  "/var/lib/kubelet",
];

export const SNAPSHOT_SECTION_MARKERS = {
  df: "@@DF",
  diskstats: "@@DISKSTATS",
  dm: "@@DM",
} as const;

function decodeMountEscapes(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

export function parseProcMounts(text: string): MountEntry[] {
  const entries: MountEntry[] = [];

  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) {
      continue;
    }

    entries.push({
      device: decodeMountEscapes(parts[0]),
      mountPoint: decodeMountEscapes(parts[1]),
      fsType: parts[2],
    });
  }

  return entries;
}

/**
 * Parses `df -P -k` output. The mount point is the last column and may contain spaces,
 * so the regex anchors on the numeric columns.
 */
export function parseDfPosix(text: string): DfEntry[] {
  const entries: DfEntry[] = [];

  for (const line of text.split("\n")) {
    const match = line.trim().match(/^(?<fs>.+?)\s+(?<total>\d+)\s+(?<used>\d+)\s+(?<avail>\d+)\s+(?:\d+%|-)\s+(?<mount>\/.*)$/);
    if (!match?.groups) {
      continue;
    }

    entries.push({
      filesystem: match.groups.fs,
      totalBytes: Number(match.groups.total) * 1024,
      usedBytes: Number(match.groups.used) * 1024,
      availableBytes: Number(match.groups.avail) * 1024,
      mountPoint: match.groups.mount,
    });
  }

  return entries;
}

export function parseDiskstats(text: string): Record<string, DiskstatsEntry> {
  const entries: Record<string, DiskstatsEntry> = {};

  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    // major minor name reads rmerged sectorsRead msRead writes wmerged sectorsWritten msWrite inFlight ioTicks weighted ...
    if (parts.length < 14) {
      continue;
    }

    const sectorsRead = Number(parts[5]);
    const sectorsWritten = Number(parts[9]);
    const ioTicksMs = Number(parts[12]);
    if (![sectorsRead, sectorsWritten, ioTicksMs].every(Number.isFinite)) {
      continue;
    }

    entries[parts[2]] = { name: parts[2], sectorsRead, sectorsWritten, ioTicksMs };
  }

  return entries;
}

/** Parses lines of "dm-0 vg0-data" into { "vg0-data": "dm-0" }. */
export function parseDmMap(text: string): Record<string, string> {
  const map: Record<string, string> = {};

  for (const line of text.split("\n")) {
    const [kernelName, mapperName] = line.trim().split(/\s+/);
    if (kernelName && mapperName) {
      map[mapperName] = kernelName;
    }
  }

  return map;
}

/** Splits the combined output of the remote snapshot script into its sections. */
export function splitSnapshotSections(text: string): { mounts: string; df: string; diskstats: string; dm: string } {
  const sections = { mounts: "", df: "", diskstats: "", dm: "" };
  let current: keyof typeof sections = "mounts";

  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line === SNAPSHOT_SECTION_MARKERS.df) {
      current = "df";
      continue;
    }
    if (line === SNAPSHOT_SECTION_MARKERS.diskstats) {
      current = "diskstats";
      continue;
    }
    if (line === SNAPSHOT_SECTION_MARKERS.dm) {
      current = "dm";
      continue;
    }
    sections[current] += `${line}\n`;
  }

  return sections;
}

export function isMonitoredMount(mount: MountEntry): boolean {
  if (!REAL_FILESYSTEM_TYPES.has(mount.fsType)) {
    return false;
  }

  return !EXCLUDED_MOUNT_PREFIXES.some(
    (prefix) => mount.mountPoint === prefix || mount.mountPoint.startsWith(`${prefix}/`)
  );
}

export function resolveBlockDeviceName(device: string, dmMap: Record<string, string>): string {
  if (device.startsWith("/dev/mapper/")) {
    return dmMap[device.slice("/dev/mapper/".length)] || "";
  }

  if (device.startsWith("/dev/") && !device.startsWith("/dev/disk/")) {
    return device.slice("/dev/".length);
  }

  return "";
}

export function computeIoRates(
  prev: DiskstatsEntry | undefined,
  curr: DiskstatsEntry | undefined,
  elapsedMs: number
): DriveIoRates | null {
  if (!prev || !curr || !(elapsedMs > 0)) {
    return null;
  }

  const readSectors = curr.sectorsRead - prev.sectorsRead;
  const writtenSectors = curr.sectorsWritten - prev.sectorsWritten;
  const ioTicks = curr.ioTicksMs - prev.ioTicksMs;

  // Counters went backwards (reboot / device re-attached) - skip this interval
  if (readSectors < 0 || writtenSectors < 0 || ioTicks < 0) {
    return null;
  }

  const elapsedSeconds = elapsedMs / 1000;
  return {
    readBps: (readSectors * SECTOR_BYTES) / elapsedSeconds,
    writeBps: (writtenSectors * SECTOR_BYTES) / elapsedSeconds,
    busyPct: Math.min(100, Math.max(0, (ioTicks / elapsedMs) * 100)),
  };
}

function preferMountPoint(a: string, b: string): string {
  if (a === "/" || b === "/") {
    return "/";
  }
  if (a.length !== b.length) {
    return a.length < b.length ? a : b;
  }
  return a.localeCompare(b) <= 0 ? a : b;
}

/**
 * Joins mounts with df usage and diskstats deltas into one sample per real drive.
 * Bind mounts and btrfs subvolumes of the same device are collapsed into one entry.
 */
export function buildDriveSamples(prev: RawDiskSnapshot | null, curr: RawDiskSnapshot): DriveSample[] {
  const dfByMount = new Map<string, DfEntry>();
  for (const entry of curr.df) {
    dfByMount.set(entry.mountPoint, entry);
  }

  const byDevice = new Map<string, DriveSample>();
  const elapsedMs = prev ? curr.takenAt - prev.takenAt : 0;

  for (const mount of curr.mounts) {
    if (!isMonitoredMount(mount)) {
      continue;
    }

    const usage = dfByMount.get(mount.mountPoint);
    if (!usage || usage.totalBytes <= 0) {
      continue;
    }

    const existing = byDevice.get(mount.device);
    if (existing) {
      existing.mountPoint = preferMountPoint(existing.mountPoint, mount.mountPoint);
      continue;
    }

    const blockDevice = resolveBlockDeviceName(mount.device, curr.dmMap);
    const hasStats = Boolean(blockDevice && curr.diskstats[blockDevice]);
    const usedPlusAvailable = usage.usedBytes + usage.availableBytes;

    byDevice.set(mount.device, {
      mountPoint: mount.mountPoint,
      device: mount.device,
      fsType: mount.fsType,
      totalBytes: usage.totalBytes,
      usedBytes: usage.usedBytes,
      availableBytes: usage.availableBytes,
      // Same formula as df's "Use%" column (reserved blocks excluded)
      usedPct: usedPlusAvailable > 0 ? (usage.usedBytes / usedPlusAvailable) * 100 : 0,
      blockDevice: hasStats ? blockDevice : "",
      io: hasStats && prev
        ? computeIoRates(prev.diskstats[blockDevice], curr.diskstats[blockDevice], elapsedMs)
        : null,
    });
  }

  return Array.from(byDevice.values()).sort((a, b) => a.mountPoint.localeCompare(b.mountPoint));
}
