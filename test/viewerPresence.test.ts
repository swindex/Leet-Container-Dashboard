import { describe, expect, it, vi } from "vitest";
import { createViewerPresence } from "../src/lib/viewerPresence.js";

describe("viewer presence", () => {
  it("is idle until activity and goes idle again after the window", () => {
    let currentTime = 0;
    const presence = createViewerPresence({ idleAfterMs: 1000, now: () => currentTime });

    expect(presence.isActive()).toBe(false);

    presence.markActive();
    expect(presence.isActive()).toBe(true);

    currentTime = 999;
    expect(presence.isActive()).toBe(true);

    currentTime = 1000;
    expect(presence.isActive()).toBe(false);
  });

  it("notifies listeners only when activity resumes after being idle", () => {
    let currentTime = 0;
    const presence = createViewerPresence({ idleAfterMs: 1000, now: () => currentTime });
    const listener = vi.fn();
    presence.onBecameActive(listener);

    presence.markActive();
    currentTime = 500;
    presence.markActive();
    expect(listener).toHaveBeenCalledTimes(1);

    currentTime = 2000;
    presence.markActive();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
