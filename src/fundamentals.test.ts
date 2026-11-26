// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test";
import { fundamentalsSeries, rewriteFundamentals } from "./fundamentals";
import type { RunnerCandles, RunRequest } from "./protocol";
import { runPine } from "./run";
import { executeServerRun } from "./server/execute";
import { HOUR_MS, START_MS, syntheticCandles } from "./testing";

const DAY_MS = 24 * HOUR_MS;

/** A daily step series as the embedder answers: value from `changes[day]` on, volume 1 that day. */
function steps(days: number, changes: Record<number, number>, first = START_MS - DAY_MS): RunnerCandles {
  const candles: RunnerCandles = { time: [], open: [], high: [], low: [], close: [], volume: [] };
  let value = Number.NaN;
  for (let day = 0; day < days; day += 1) {
    const changed = changes[day] !== undefined;
    if (changed) value = changes[day]!;
    if (Number.isNaN(value)) continue;
    candles.time.push(first + day * DAY_MS);
    for (const column of [candles.open, candles.high, candles.low, candles.close]) column.push(value);
    candles.volume.push(changed ? 1 : 0);
  }
  return candles;
}

function request(source: string, timeframe = "60", count = 24 * 4): RunRequest {
  const stepMs = timeframe === "D" ? DAY_MS : HOUR_MS;
  return {
    type: "pine-runner:run",
    id: "run",
    source: `//@version=6\nindicator("f")\n${source}`,
    candles: syntheticCandles(count, stepMs),
    timeframe,
    symbol: "spot:NVDAXUSDT",
    syminfo: { prefix: "BYBIT" },
  };
}

async function plotted(run: RunRequest, answer: (symbol: string) => RunnerCandles) {
  const asked: { symbol: string; timeframe: string }[] = [];
  const reply = await runPine(run, async (query) => {
    asked.push({ symbol: query.symbol, timeframe: query.timeframe });
    return answer(query.symbol);
  });
  const values = reply.result?.plots[0]?.points.map((point) => point.value) ?? [];
  return { reply, asked, values };
}

describe("rewriteFundamentals", () => {
  test("reads positional, named and nested arguments and leaves strings and comments alone", () => {
    const source = [
      'pe = close / request.financial(syminfo.tickerid, "EARNINGS_PER_SHARE_DILUTED", "TTM")',
      'rev = request.financial(symbol = "NASDAQ:AAPL", period = "FQ", financial_id = "TOTAL_REVENUE", ignore_invalid_symbol = true)',
      'eps = math.max(request.earnings(input.symbol("NASDAQ:NVDA"), earnings.actual, barmerge.gaps_on), 0)',
      '// request.financial("A", "B", "FQ") stays in this comment',
      'label = "request.dividends(x)"',
    ].join("\n");
    const rewritten = rewriteFundamentals(source).split("\n");
    expect(rewritten[0]).toBe(
      'pe = close / request.security("DARVAS_FINANCIAL|" + str.replace_all(syminfo.tickerid, ":", "~") + "|" + ("EARNINGS_PER_SHARE_DILUTED") + "|" + ("TTM"), "D", close)',
    );
    expect(rewritten[1]).toBe(
      'rev = request.security("DARVAS_FINANCIAL|" + str.replace_all("NASDAQ:AAPL", ":", "~") + "|" + ("TOTAL_REVENUE") + "|" + ("FQ") + "|na", "D", close)',
    );
    expect(rewritten[2]).toBe(
      'eps = math.max(request.security("DARVAS_EARNINGS|" + str.replace_all(input.symbol("NASDAQ:NVDA"), ":", "~") + "|earnings_actual", "D", volume > 0 ? close : na, gaps = barmerge.gaps_on), 0)',
    );
    expect(rewritten.slice(3)).toEqual(source.split("\n").slice(3));
  });

  test("leaves what Darvas does not hold to PineTS, which answers na", () => {
    for (const call of [
      'request.financial("NASDAQ:AAPL", "TOTAL_REVENUE", "FH")',
      "request.earnings(syminfo.tickerid, earnings.estimate)",
      "request.dividends(syminfo.tickerid, dividends.net)",
      "request.splits(syminfo.tickerid)",
      "request.financial(syminfo.tickerid, unknown_param = 1)",
    ]) {
      expect(rewriteFundamentals(`x = ${call}`)).toBe(`x = ${call}`);
    }
    expect(rewriteFundamentals('u = request.economic("US", "UR")')).toBe(
      'u = request.security("DARVAS_ECONOMIC|" + ("US") + "|" + ("UR") + "|na", "D", close)',
    );
  });
});

describe("fundamentalsSeries", () => {
  const onChart = (symbol: string) => (symbol === "BYBIT:NVDAXUSDT" ? "spot:NVDAXUSDT" : symbol);
  test("forwards a reserved symbol with its colons back and the chart's own symbol in place", () => {
    expect(fundamentalsSeries("DARVAS_FINANCIAL|NASDAQ~AAPL|TOTAL_REVENUE|FQ", onChart)).toEqual({
      symbol: "DARVAS_FINANCIAL|NASDAQ:AAPL|TOTAL_REVENUE|FQ",
      ignore: false,
    });
    expect(fundamentalsSeries("DARVAS_SPLITS|BYBIT~NVDAXUSDT|splits_numerator|na", onChart)).toEqual({
      symbol: "DARVAS_SPLITS|spot:NVDAXUSDT|splits_numerator",
      ignore: true,
    });
    expect(fundamentalsSeries("BTCUSDT", onChart)).toBeNull();
  });
});

describe("fundamentals in a run", () => {
  test("asks for the chart stock's daily series and holds each day's value until the next", async () => {
    // The value changes on the second day; the series starts the day before the chart.
    const { asked, values } = await plotted(
      request('plot(request.financial(syminfo.tickerid, "EARNINGS_PER_SHARE_DILUTED", "TTM"))'),
      () => steps(6, { 0: 2.5, 2: 3.1 }),
    );
    expect(asked).toEqual([
      { symbol: "DARVAS_FINANCIAL|spot:NVDAXUSDT|EARNINGS_PER_SHARE_DILUTED|TTM", timeframe: "D" },
    ]);
    // Hourly bars without lookahead show the day before until the day's last hour.
    expect(values.slice(0, 23)).toEqual(Array(23).fill(2.5));
    expect(values[23]).toBe(2.5);
    expect(values.slice(24, 47)).toEqual(Array(23).fill(2.5));
    expect(values[47]).toBe(3.1);
    expect(values.slice(48)).toEqual(Array(48).fill(3.1));
  });

  test("shows a daily chart's value on the day it was public", async () => {
    const { values } = await plotted(
      request('plot(request.dividends("NASDAQ:NVDA"))', "D", 4),
      () => steps(6, { 0: 0.01, 2: 0.04 }),
    );
    expect(values).toEqual([0.01, 0.04, 0.04, 0.04]);
  });

  test("shows a value only on the bar it changed with gaps on", async () => {
    const { values } = await plotted(
      request('plot(request.splits("NVDA", splits.numerator, barmerge.gaps_on))', "D", 4),
      () => steps(6, { 0: 1, 2: 10 }),
    );
    expect(values).toEqual([null, 10, null, null]);
  });

  test("is na with ignore_invalid_symbol and fails the run without it", async () => {
    const missing = () => {
      throw new Error("request.financial: BTC-USDT is not a US company on Darvas");
    };
    const ignored = await plotted(
      request('plot(request.financial(syminfo.tickerid, "TOTAL_REVENUE", "FQ", ignore_invalid_symbol = true))'),
      missing,
    );
    expect(ignored.reply.ok).toBe(true);
    expect(ignored.values.every((value) => value === null)).toBe(true);
    const failed = await plotted(request('plot(request.financial(syminfo.tickerid, "TOTAL_REVENUE", "FQ"))'), missing);
    expect(failed.reply.error?.message).toBe("request.financial: BTC-USDT is not a US company on Darvas");
  });

  test("hands request.security a TradingView ticker without its exchange prefix", async () => {
    // PineTS keeps the text after the prefix; the embedder resolves BTCUSDT on the chart's venue.
    const { asked } = await plotted(request('plot(request.security("BINANCE:BTCUSDT", "D", close))'), () =>
      steps(6, { 0: 1 }),
    );
    expect(asked).toEqual([{ symbol: "BTCUSDT", timeframe: "D" }]);
  });
});

describe("fundamentals on the server", () => {
  test("asks for the series and takes back a failed one as a failure the script may ignore", async () => {
    const source = '//@version=6\nindicator("f")\nplot(request.economic("US", "UR"))';
    const base = { source, candles: syntheticCandles(48), timeframe: "60", symbol: "BTCUSDT" };
    const first = await executeServerRun(base);
    if (first.ok || !("needs" in first)) throw new Error("expected needs");
    expect(first.needs).toMatchObject([{ symbol: "DARVAS_ECONOMIC|US|UR", timeframe: "D" }]);
    const second = await executeServerRun({
      ...base,
      series: [{ ...first.needs[0]!, error: "request.economic: US UR is not available" }],
    });
    if (!second.ok) throw new Error("expected a result");
    expect(second.result.plots[0]?.points.every((point) => point.value === null)).toBe(true);
  });
});
