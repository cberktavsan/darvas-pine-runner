// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test";
import type { RunnerCandles, RunRequest } from "./protocol";
import type { FetchCandles } from "./provider";
import { runPine } from "./run";
import { HOUR_MS, START_MS, syntheticCandles } from "./testing";

/** The chart's hourly bars grouped `hours` at a time, the last group still open. */
function grouped(hourly: RunnerCandles, hours: number): RunnerCandles {
  const out: RunnerCandles = { time: [], open: [], high: [], low: [], close: [], volume: [] };
  for (let i = 0; i < hourly.time.length; i += hours) {
    const end = Math.min(i + hours, hourly.time.length);
    out.time.push(hourly.time[i]!);
    out.open.push(hourly.open[i]!);
    out.high.push(Math.max(...hourly.high.slice(i, end)));
    out.low.push(Math.min(...hourly.low.slice(i, end)));
    out.close.push(hourly.close[end - 1]!);
    out.volume.push(hourly.volume.slice(i, end).reduce((sum, v) => sum + v, 0));
  }
  return out;
}

/** Each hourly bar cut into four 15-minute bars that end at the hour's close. */
function quarters(hourly: RunnerCandles): RunnerCandles {
  const out: RunnerCandles = { time: [], open: [], high: [], low: [], close: [], volume: [] };
  hourly.time.forEach((time, i) => {
    for (let q = 0; q < 4; q += 1) {
      out.time.push(time + q * 15 * 60_000);
      out.open.push(hourly.open[i]!);
      out.high.push(hourly.high[i]!);
      out.low.push(hourly.low[i]!);
      out.close.push(q === 3 ? hourly.close[i]! : hourly.open[i]! + q);
      out.volume.push(hourly.volume[i]! / 4);
    }
  });
  return out;
}

async function run(source: string, chart: RunnerCandles, series: Record<string, RunnerCandles>) {
  const asked: string[] = [];
  const fetchCandles: FetchCandles = async (query) => {
    asked.push(`${query.symbol} ${query.timeframe}`);
    const candles = series[query.timeframe];
    if (!candles) throw new Error(`request.security: no ${query.timeframe} data for ${query.symbol}`);
    return candles;
  };
  const request: RunRequest = { type: "pine-runner:run", id: "tf", source, candles: chart, timeframe: "60", symbol: "BTCUSDT" };
  return { reply: await runPine(request, fetchCandles), asked };
}

const closes = (reply: Awaited<ReturnType<typeof run>>["reply"]) =>
  reply.result?.plots[0]?.points.map((point) => point.value) ?? [];

describe("indicator(timeframe=...)", () => {
  // Two whole days and half of a third: the third daily bar is still open when the chart ends.
  const chart = syntheticCandles(60);
  const daily = grouped(chart, 24);

  test("runs on that timeframe and shows each value on the chart bar that closes it", async () => {
    const { reply, asked } = await run('//@version=6\nindicator("D", timeframe="D")\nplot(close, "c")', chart, { D: daily });
    const values = closes(reply);

    expect(asked).toEqual(["BTCUSDT D"]);
    expect(reply.result?.plots[0]?.points.map((point) => point.time)).toEqual(chart.time);
    expect(values[23]).toBe(daily.close[0]!);
    expect(values[47]).toBe(daily.close[1]!);
    // Gaps by default: the other bars are na, and so is the day that has not closed.
    expect(values.filter((value) => value !== null)).toHaveLength(2);
  });

  test("repeats the latest value without gaps and shows the open bar on the last chart bar", async () => {
    const source = '//@version=6\nindicator("D", timeframe="D", timeframe_gaps=false)\nplot(close, "c")';
    const values = closes((await run(source, chart, { D: daily })).reply);

    expect(values.slice(0, 23).every((value) => value === null)).toBe(true);
    expect(new Set(values.slice(23, 47))).toEqual(new Set([daily.close[0]!]));
    expect(new Set(values.slice(47, 59))).toEqual(new Set([daily.close[1]!]));
    expect(values[59]).toBe(daily.close[2]!);
  });

  test("shows a lower timeframe's last intrabar on each chart bar", async () => {
    const short = syntheticCandles(6);
    const { reply } = await run('//@version=6\nindicator("15", timeframe="15")\nplot(close, "c")', short, { "15": quarters(short) });

    expect(closes(reply)).toEqual(short.close);
  });

  test("moves alerts to the chart bar their value appears on", async () => {
    const source = '//@version=6\nindicator("D", timeframe="D")\nalertcondition(true, "Any", "day closed")\nplot(close)';
    const { reply } = await run(source, chart, { D: daily });

    expect(reply.result?.alerts.map((alert) => alert.time)).toEqual([START_MS + 23 * HOUR_MS, START_MS + 47 * HOUR_MS]);
  });

  test("runs on the chart's bars when the argument names the chart's timeframe", async () => {
    const { reply, asked } = await run('//@version=6\nindicator("60", timeframe="60")\nplot(close)', chart, {});

    expect(asked).toEqual([]);
    expect(closes(reply)).toEqual(chart.close);
  });

  test("names the timeframe when its candles are not available", async () => {
    const { reply } = await run('//@version=6\nindicator("W", timeframe="W")\nplot(close)', chart, {});

    expect(reply.error?.message).toBe('indicator(timeframe="W"): no W data for BTCUSDT');
  });

  test("refuses drawings, as TradingView does", async () => {
    const source = '//@version=6\nindicator("D", timeframe="D")\nif barstate.islast\n    label.new(bar_index, close, "x")\nplot(close)';
    const { reply } = await run(source, chart, { D: daily });

    expect(reply.error?.message).toContain('indicator(timeframe="D") cannot be used with labels');
  });
});
