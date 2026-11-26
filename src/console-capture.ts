// SPDX-License-Identifier: AGPL-3.0-only
// PineTS prints `log.info`, `log.warning` and `log.error` with console.log, console.warn and
// console.error. The runner collects those lines for the run result instead: in the server child
// stdout carries the JSON answer, and a stray line there broke it.
import type { LogLine } from "./protocol";

const MAX_LINES = 1_000;
const MAX_LINE_LENGTH = 1_000;
const METHODS = { log: "info", info: "info", debug: "info", warn: "warning", error: "error" } as const;
type Method = keyof typeof METHODS;
// PineTS starts a script's log line with the bar time in brackets.
const BAR_TIME = /^\[([^\]]+)\] ([\s\S]*)$/u;

function toLine(level: LogLine["level"], args: unknown[]): LogLine {
  const text = args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" ");
  const stamped = BAR_TIME.exec(text);
  const time = stamped ? Date.parse(stamped[1]!) : Number.NaN;
  const message = (Number.isFinite(time) ? stamped![2]! : text).slice(0, MAX_LINE_LENGTH);
  return Number.isFinite(time) ? { level, time, message } : { level, message };
}

export interface ConsoleCapture {
  /** The newest lines, at most 1,000. */
  lines(): LogLine[];
  restore(): void;
}

/** Replaces the console until `restore()`. Runs are one at a time per process or worker, so a global swap is safe. */
export function captureConsole(): ConsoleCapture {
  const saved = new Map<Method, (...args: unknown[]) => void>();
  let lines: LogLine[] = [];
  for (const method of Object.keys(METHODS) as Method[]) {
    saved.set(method, console[method]);
    console[method] = (...args: unknown[]) => {
      lines.push(toLine(METHODS[method], args));
      // Dropping the oldest half at a time keeps a script that logs in a loop cheap.
      if (lines.length >= 2 * MAX_LINES) lines = lines.slice(-MAX_LINES);
    };
  }
  return {
    lines: () => lines.slice(-MAX_LINES),
    restore: () => {
      for (const [method, original] of saved) console[method] = original;
    },
  };
}
