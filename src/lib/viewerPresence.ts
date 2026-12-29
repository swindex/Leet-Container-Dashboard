// Must exceed the slowest dashboard refresh (60s) so an open dashboard never looks idle between polls
export const VIEWER_IDLE_MS = 2 * 60_000;

export type ViewerPresence = {
  /** Records activity from an authenticated UI request. */
  markActive: () => void;
  /** True while an authenticated request was seen within the idle window. */
  isActive: () => boolean;
  /** Called when activity resumes after an idle period, so background work can refresh right away. */
  onBecameActive: (listener: () => void) => void;
};

export function createViewerPresence(options: { idleAfterMs?: number; now?: () => number } = {}): ViewerPresence {
  const idleAfterMs = options.idleAfterMs ?? VIEWER_IDLE_MS;
  const now = options.now ?? Date.now;
  const listeners: Array<() => void> = [];
  let lastSeenAt: number | null = null;

  function isActive(): boolean {
    return lastSeenAt !== null && now() - lastSeenAt < idleAfterMs;
  }

  function markActive(): void {
    const wasActive = isActive();
    lastSeenAt = now();
    if (!wasActive) {
      for (const listener of listeners) {
        listener();
      }
    }
  }

  function onBecameActive(listener: () => void): void {
    listeners.push(listener);
  }

  return { markActive, isActive, onBecameActive };
}
