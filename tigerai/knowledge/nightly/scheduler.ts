// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { brainEnabled } from "../../config";
import { config } from "./settings";
import { runNight } from "./run";

const TIMER = Symbol.for("tigerai:brain-nightly");
const step = 5 * 60_000;
type Schedule = { interval: ReturnType<typeof setInterval>; initial: ReturnType<typeof setTimeout> };

export function reconcileNightScheduler() {
  const g = globalThis as unknown as Record<symbol, Schedule | undefined>;
  const previous = g[TIMER];
  const settings = brainEnabled() ? config() : undefined;
  if (!settings?.extract && !settings?.facts) {
    if (previous) {
      clearInterval(previous.interval);
      clearTimeout(previous.initial);
      g[TIMER] = undefined;
    }
    return;
  }
  if (previous) return;
  const tick = () => {
    try {
      reconcileNightScheduler();
      if (!g[TIMER]) return;
      void runNight({ scheduled: true }).catch(() => console.error("[tigerai] brain nightly pass failed"));
    } catch {
      console.error("[tigerai] brain scheduler failed");
    }
  };
  g[TIMER] = { interval: setInterval(tick, step).unref(), initial: setTimeout(tick, 15_000).unref() };
}
