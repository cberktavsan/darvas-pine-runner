import { describe, expect, test } from "bun:test";
import type { RunRequest } from "./protocol";
import { runPine } from "./run";
import { START_MS, HOUR_MS, syntheticCandles } from "./testing";

const noSeries = async (): Promise<never> => {
  throw new Error("no other series");
};

function run(source: string, count = 120) {
  const request: RunRequest = {
    type: "pine-runner:run",
    id: "run",
    source,
    candles: syntheticCandles(count),
    timeframe: "60",
    symbol: "BTCUSDT",
  };
  return runPine(request, noSeries);
}

describe("runPine", () => {
  test("returns log.* lines with their bar time and leaves the console as it was", async () => {
    const log = console.log;
    const reply = await run(`//@version=6
indicator("logs")
if bar_index < 2
    log.info("bar {0}", bar_index)
if barstate.islast
    log.warning("last")
    log.error("done")
plot(close)`);

    expect(console.log).toBe(log);
    expect(reply.result?.logs).toEqual([
      { level: "info", time: START_MS, message: "bar 0" },
      { level: "info", time: START_MS + HOUR_MS, message: "bar 1" },
      { level: "warning", time: START_MS + 119 * HOUR_MS, message: "last" },
      { level: "error", time: START_MS + 119 * HOUR_MS, message: "done" },
    ]);
  });

  test("keeps the newest thousand lines of a script that logs on every bar", async () => {
    const reply = await run('//@version=6\nindicator("chatty")\nfor i = 0 to 9\n    log.info("{0}", bar_index)\nplot(close)', 300);
    expect(reply.result?.logs).toHaveLength(1_000);
    expect(reply.result?.logs.at(-1)?.message).toBe("299");
  });

  test("returns the alert events of every bar, the last closed one included", async () => {
    const reply = await run(`//@version=6
indicator("alerts", overlay=true)
up = close > open
alertcondition(up, "Up bar", "closed above its open")
if barstate.islast
    alert("last bar " + str.tostring(bar_index))
plot(close)`);
    const alerts = reply.result?.alerts ?? [];
    const conditions = alerts.filter((alert) => alert.type === "alertcondition");

    expect(conditions.length).toBeGreaterThan(10);
    expect(conditions[0]).toMatchObject({ id: "alertcondition_0", title: "Up bar", message: "closed above its open" });
    expect(alerts.at(-1)).toMatchObject({ type: "alert", message: "last bar 119", time: START_MS + 119 * HOUR_MS });
  });

  test("runs a strategy() script and returns its trades", async () => {
    const reply = await run(`//@version=6
strategy("Cross", overlay=true)
fast = ta.sma(close, 5)
slow = ta.sma(close, 20)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long)
if ta.crossunder(fast, slow)
    strategy.entry("Short", strategy.short)
plot(fast, "fast")`);
    const strategy = reply.result?.strategy;

    expect(reply.result).toMatchObject({ title: "Cross", overlay: true });
    expect(reply.result?.plots.map((plot) => plot.title)).toEqual(["fast"]);
    expect(strategy?.closedTrades.length).toBeGreaterThan(2);
    expect(strategy?.closedTrades[0]).toMatchObject({ direction: "short", entryId: "Short", exitId: "Long" });
    expect(strategy?.closedTrades[0]?.exitTime).toBeGreaterThan(strategy!.closedTrades[0]!.entryTime);
    expect(strategy?.openTrades).toHaveLength(1);
    expect(strategy?.openTrades[0]).not.toHaveProperty("exitTime");
  });

  test("says a library import is not supported yet", async () => {
    const reply = await run('//@version=6\nindicator("lib")\nimport TradingView/ta/7 as tvta\nplot(tvta.ama(close, 10))');
    expect(reply.error).toEqual({
      message: "Pine libraries are not supported yet (import TradingView/ta/7 at 3:1)",
      line: 3,
      column: 1,
    });
  });

  test("ends time_close where the next bar opens", async () => {
    const reply = await run('//@version=6\nindicator("close")\nplot(time_close - time, "length")', 3);
    expect(reply.result?.plots[0]?.points.map((point) => point.value)).toEqual([HOUR_MS, HOUR_MS, HOUR_MS]);
  });
});
