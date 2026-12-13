import type { Pace } from "./controller";

/** The loops at test speed: the render still waits out its debounce, only shorter. */
export const FAST: Pace = { health: 40, live: 40, liveIdle: 40, jobsBusy: 20, jobsIdle: 40, render: 40, clips: 20, save: 20, retry: 20 };

export async function until(ok: () => boolean, what = "condition", ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
