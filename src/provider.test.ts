import { describe, expect, test } from "bun:test";
import { Indicator, PineTS } from "pinets";
import { heikinAshi, toPineTsCandles } from "./candles";
import type { RunRequest } from "./protocol";
import { createProvider, inferMintick } from "./provider";
import { HOUR_MS, START_MS, syntheticCandles } from "./testing";

const DAY_MS = 24 * HOUR_MS;

function request(source: string): RunRequest {
  return {
    type: "pine-runner:run",
    id: "run-1",
    source,
    candles: syntheticCandles(24 * 6),
    timeframe: "60",
    symbol: "BTC-USDT-SWAP",
  };
}

describe("createProvider", () => {
  test("serves the chart series itself and exposes syminfo", async () => {
    const calls: unknown[] = [];
    const run = request(`//@version=6
indicator("info")
same = request.security(syminfo.tickerid, timeframe.period, close)
plot(same - close, "diff")
plot(syminfo.mintick, "tick")`);
    const { provider } = createProvider(run, async (query) => {
      calls.push(query);
      throw new Error("the chart series must not be requested from the embedder");
    });
    const ctx = await new PineTS(provider, run.symbol, run.timeframe).run(new Indicator(run.source));
    const plots = ctx.plots as Record<string, { data: { value: number }[] }>;

    expect(calls).toEqual([]);
    expect(plots.diff?.data.at(-1)?.value).toBe(0);
    expect(plots.tick?.data.at(-1)?.value).toBeGreaterThan(0);
  });

  test("asks the embedder for another timeframe once and aligns it to the chart", async () => {
    const calls: { symbol: string; timeframe: string }[] = [];
    const daily = syntheticCandles(8, DAY_MS);
    daily.time = daily.time.map((_, index) => START_MS - DAY_MS + index * DAY_MS);
    const run = request(`//@version=6
indicator("htf", overlay=true)
d = request.security(syminfo.tickerid, "D", close)
again = request.security(syminfo.tickerid, "D", close)
plot(d, "daily")
plot(again, "again")`);
    const { provider } = createProvider(run, async (query) => {
      calls.push({ symbol: query.symbol, timeframe: query.timeframe });
      return daily;
    });
    const ctx = await new PineTS(provider, run.symbol, run.timeframe).run(new Indicator(run.source));
    const plots = ctx.plots as Record<string, { data: { value: number }[] }>;
    const values = plots.daily!.data.map((point) => point.value).filter(Number.isFinite);

    expect(calls).toEqual([{ symbol: "BTC-USDT-SWAP", timeframe: "D" }]);
    expect(values.length).toBeGreaterThan(0);
    // Every value the script saw is a close of the daily series the embedder returned.
    expect(values.every((value) => daily.close.includes(value))).toBe(true);
    expect(plots.again!.data.at(-1)?.value).toBe(plots.daily!.data.at(-1)!.value);
  });

  test("records an embedder failure and still lets the run finish", async () => {
    const run = request(`//@version=6
indicator("missing")
plot(request.security("DXY", "D", close), "dxy")
plot(close, "close")`);
    const { provider, failures } = createProvider(run, async () => {
      throw new Error("request.security: symbol not available (DXY, D)");
    });
    // A rejected data source would leave PineTS waiting forever; the run has to return.
    await new PineTS(provider, run.symbol, run.timeframe).run(new Indicator(run.source)).catch(
      () => null, // The script may also fail on the empty series; `failures` carries the cause.
    );
    expect(failures).toEqual(["request.security: symbol not available (DXY, D)"]);
  });
});

describe("syminfo", () => {
  test("carries what the embedder sent and reads the rest as na", async () => {
    const run = {
      ...request(`//@version=6
indicator("syminfo")
plot(syminfo.tickerid == "OKX:BTC-USDT-SWAP" and syminfo.prefix == "OKX" and syminfo.ticker == "BTC-USDT-SWAP" ? 1 : 0, "ids")
plot(syminfo.basecurrency == "BTC" and syminfo.currency == "USDT" and syminfo.type == "crypto" ? 1 : 0, "kind")
plot(na(syminfo.employees) and na(syminfo.shares_outstanding_total) ? 1 : 0, "fundamentals")`),
      syminfo: { prefix: "OKX", type: "crypto", basecurrency: "BTC", currency: "USDT" },
    };
    const { provider } = createProvider(run, async () => {
      throw new Error("no other series");
    });
    const ctx = await new PineTS(provider, run.symbol, run.timeframe).run(new Indicator(run.source));
    const plots = ctx.plots as Record<string, { data: { value: number }[] }>;

    expect([plots.ids, plots.kind, plots.fundamentals].map((plot) => plot?.data.at(-1)?.value)).toEqual([1, 1, 1]);
  });

  test("reads the chart's ticker back under the symbol the embedder sent", async () => {
    const calls: string[] = [];
    const run = {
      ...request(`//@version=6
indicator("binance")
plot(syminfo.tickerid == "BINANCE:BTCUSDT" and syminfo.ticker == "BTCUSDT" ? 1 : 0, "ids")
plot(request.security(syminfo.tickerid, timeframe.period, close) - close, "same")
plot(request.security(syminfo.tickerid, "240", close), "h4")`),
      symbol: "spot:BTCUSDT",
      syminfo: { prefix: "BINANCE" },
    };
    const { provider } = createProvider(run, async (query) => {
      calls.push(query.symbol);
      return syntheticCandles(60, 4 * HOUR_MS);
    });
    const ctx = await new PineTS(provider, run.symbol, run.timeframe).run(new Indicator(run.source));
    const plots = ctx.plots as Record<string, { data: { value: number }[] }>;

    expect(plots.ids?.data.at(-1)?.value).toBe(1);
    expect(plots.same?.data.at(-1)?.value).toBe(0);
    expect(calls).toEqual(["spot:BTCUSDT"]);
  });
});

describe("ticker.heikinashi", () => {
  test("serves the chart's own bars as Heikin Ashi", async () => {
    const run = request(`//@version=6
indicator("ha", overlay=true)
plot(request.security(ticker.heikinashi(syminfo.tickerid), timeframe.period, close), "haClose")
plot(request.security(ticker.heikinashi(syminfo.tickerid), timeframe.period, open), "haOpen")`);
    const { provider } = createProvider(run, async () => {
      throw new Error("the chart series must not be requested from the embedder");
    });
    const ctx = await new PineTS(provider, run.symbol, run.timeframe).run(new Indicator(run.source));
    const plots = ctx.plots as Record<string, { data: { value: number }[] }>;
    const expected = heikinAshi(toPineTsCandles(run.candles, run.timeframe));

    expect(plots.haClose?.data.map((point) => point.value)).toEqual(expected.map((row) => row.close));
    expect(plots.haOpen?.data.at(-1)?.value).toBe(expected.at(-1)!.open);
  });

  test("asks the embedder for the plain series of another timeframe", async () => {
    const calls: string[] = [];
    const run = request(`//@version=6
indicator("ha4h")
plot(request.security(ticker.heikinashi(syminfo.tickerid), "240", close), "ha")`);
    const { provider } = createProvider(run, async (query) => {
      calls.push(`${query.symbol} ${query.timeframe}`);
      return syntheticCandles(60, 4 * HOUR_MS);
    });
    await new PineTS(provider, run.symbol, run.timeframe).run(new Indicator(run.source));
    expect(calls).toEqual(["BTC-USDT-SWAP 240"]);
  });
});

describe("inferMintick", () => {
  test("uses the finest decimal step in the closes", () => {
    expect(inferMintick([100, 100.5, 100.25])).toBe(0.01);
    expect(inferMintick([61709, 61710])).toBe(1);
    expect(inferMintick([0.00001234])).toBeCloseTo(1e-8, 12);
  });
});
