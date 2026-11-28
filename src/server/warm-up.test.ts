// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test";
import type { RunResult } from "../protocol";
import { syntheticCandles } from "../testing";
import type { ServerRunResponse } from "./contract";
import { answerServerRun } from "./execute";
import { WARM_UP_ARG } from "./pool";
import { WARM_UP_JOB } from "./warm-up";

const FIXTURE = new URL("./warm-up-fixture.ts", import.meta.url).pathname;
const DRAWINGS = ["labels", "lines", "boxes", "tables", "polylines", "linefills"] as const;
const CONSOLE = ["log", "info", "debug", "warn", "error"] as const;

// Reaches what a warm-up could leave behind: an input override, logs, alerts, and drawings,
// which PineTS numbers with counters that outlive a run.
const PROBE = `//@version=6
indicator("Probe", overlay = true)
len = input.int(14, "Length")
e = ta.ema(close, len)
plot(e, "EMA", color = close > e ? color.green : color.red)
up = ta.crossover(close, e)
plotshape(up, "Up", shape.triangleup, location.belowbar)
alertcondition(up, "Up", "Crossed up")
var t = table.new(position.top_right, 1, 1)
if up
    alert("up " + str.tostring(close), alert.freq_all)
    log.info("up " + str.tostring(bar_index))
if barstate.islast
    log.warning("last")
    a = line.new(bar_index - 10, low, bar_index, high)
    b = line.new(bar_index - 10, high, bar_index, low)
    linefill.new(a, b, color.new(color.green, 80))
    label.new(bar_index, high, "last")
    box.new(bar_index - 5, high, bar_index, low)
    table.cell(t, 0, 0, "x")`;

type Answer = Extract<ServerRunResponse, { result: RunResult }>;

function resultOf(text: string): Answer {
  const answer = JSON.parse(text) as ServerRunResponse;
  if (!answer.ok) throw new Error(`expected a result, got ${text.slice(0, 300)}`);
  return answer;
}

async function answerInFreshProcess(job: string, warm: boolean): Promise<Answer> {
  const child = Bun.spawn([process.execPath, FIXTURE, ...(warm ? [WARM_UP_ARG] : [])], {
    stdin: new Blob([job]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return resultOf(text);
}

describe("warm-up", () => {
  test("runs, draws nothing and leaves the console as it found it", async () => {
    const before = CONSOLE.map((method) => console[method]);
    const answer = resultOf(await answerServerRun(WARM_UP_JOB));
    CONSOLE.forEach((method, index) => expect(console[method]).toBe(before[index]!));
    // Its log line went into its own answer, which a child throws away, not to the console.
    expect(answer.result.logs).toHaveLength(1);
    for (const kind of DRAWINGS) expect(answer.result[kind]).toEqual([]);
  });

  test("a warmed child answers a job exactly as a cold one", async () => {
    const job = JSON.stringify({ source: PROBE, candles: syntheticCandles(400), timeframe: "60", inputs: { len: 9 } });
    const [cold, warm] = await Promise.all([answerInFreshProcess(job, false), answerInFreshProcess(job, true)]);
    // The comparison below means something only if the job reached each part.
    expect(cold.result.logs.length).toBeGreaterThan(1);
    expect(cold.result.alerts.length).toBeGreaterThan(0);
    expect(cold.result.inputs[0]).toMatchObject({ varId: "len", value: 9 });
    expect(cold.result.labels[0]).toMatchObject({ id: 0 });
    // Everything but the wall-clock time must match. A child's answer carries no timingsMs: the
    // server adds them, so they cannot differ here.
    const timeless = (answer: Answer): Answer => ({ ...answer, result: { ...answer.result, durationMs: 0 } });
    expect(timeless(warm)).toEqual(timeless(cold));
  });
});
