/**
 * Out-of-React event bus for the live run stream (screencast frames + log
 * lines). Those events arrive continuously — a frame roughly every 350ms —
 * and pushing each one through page-level state re-rendered the ENTIRE
 * dashboard (sidebar, chat, every test-case card, the script pane's hundreds
 * of syntax-highlight lines) several times per second, which is exactly the
 * mid-run stutter users saw. The bus delivers them straight to the two small
 * components that care (the live <img> and the live console), so the page
 * itself re-renders only when a run starts and when it finishes.
 *
 * Browser-only by construction — created inside the dashboard component.
 */

import type { RunLogLine } from "./runner";

export interface RunBus {
  /** Latest screencast frame (base64 JPEG) — kept for late subscribers. */
  frame: string | null;
  /** Every log line of the current/last run — kept for late subscribers. */
  logs: RunLogLine[];
  onFrame: Set<(data: string) => void>;
  onLog: Set<(line: RunLogLine) => void>;
}

export function createRunBus(): RunBus {
  return { frame: null, logs: [], onFrame: new Set(), onLog: new Set() };
}

/** Clear stored events before a new run starts. Live subscribers re-seed from
 *  their props (the page clears its run state at the same moment). */
export function resetRunBus(bus: RunBus): void {
  bus.frame = null;
  bus.logs = [];
}

export function pushFrame(bus: RunBus, data: string): void {
  bus.frame = data;
  for (const listener of bus.onFrame) listener(data);
}

export function pushLog(bus: RunBus, line: RunLogLine): void {
  bus.logs = [...bus.logs, line];
  for (const listener of bus.onLog) listener(line);
}
