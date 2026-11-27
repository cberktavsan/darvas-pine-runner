import { describe, expect, test } from "bun:test";
import type { DataRequest, RunRequest } from "./protocol";
import { runPine } from "./run";
import { HOUR_MS, START_MS, syntheticCandles } from "./testing";

type Query = Omit<DataRequest, "type" | "runId" | "requestId">;

const STEP_MS: Readonly<Record<string, number>> = { "15": HOUR_MS / 4, "240": 4 * HOUR_MS, D: 24 * HOUR_MS };

/** Runs the script on 120 hourly bars and returns the reply with every series it asked for. */
async function asked(source: string, chart: Pick<RunRequest, "symbol" | "syminfo">) {
  const queries: Query[] = [];
  const request: RunRequest = {
    type: "pine-runner:run",
    id: "run",
    source,
    candles: syntheticCandles(120),
    timeframe: "60",
    ...chart,
  };
  const reply = await runPine(request, async (query) => {
    queries.push(query);
    const step = STEP_MS[query.timeframe] ?? HOUR_MS;
    const candles = syntheticCandles(Math.ceil((120 * HOUR_MS) / step) + 2, step);
    candles.time = candles.time.map((time) => time - step);
    return candles;
  });
  return { reply, symbols: [...new Set(queries.map((query) => `${query.symbol} ${query.timeframe}`))].sort() };
}

const okx = { symbol: "BTC-USDT-SWAP", syminfo: { prefix: "OKX" } };

describe("request.security symbols", () => {
  test("reach the embedder with the exchange prefix the script wrote", async () => {
    const { reply, symbols } = await asked(
      `//@version=6
indicator("prefixes")
plot(request.security("BINANCE:ETHUSDT", "D", close), "binance")
plot(request.security(symbol = "BYBIT:SOLUSDT.P", timeframe = "D", expression = close), "named")
plot(request.security(ticker.heikinashi("HYPERLIQUID:ETHUSDC"), "D", close), "ha")
plot(request.security(ticker.new("BINANCE", "XRPUSDT", session.extended), "D", close), "modified")
lower = request.security_lower_tf("BINANCE:ETHUSDT", "15", close)
plot(array.size(lower), "lower")
plot(request.security("ETHUSDT", "D", close), "bare")`,
      okx,
    );

    expect(reply.ok).toBe(true);
    expect(symbols).toEqual([
      "BINANCE:ETHUSDT 15",
      "BINANCE:ETHUSDT D",
      "BINANCE:XRPUSDT D",
      "BYBIT:SOLUSDT.P D",
      "ETHUSDT D",
      "HYPERLIQUID:ETHUSDC D",
    ]);
  });

  test("read the chart's own ticker from the chart, bare or under the chart's prefix", async () => {
    const { reply, symbols } = await asked(
      `//@version=6
indicator("own")
plot(request.security(syminfo.tickerid, timeframe.period, close) - close, "tickerid")
plot(request.security("OKX:BTC-USDT-SWAP", timeframe.period, close) - close, "prefixed")
plot(request.security("BTC-USDT-SWAP", "D", close), "daily")`,
      okx,
    );
    const last = (title: string) => reply.result?.plots.find((plot) => plot.title === title)?.points.at(-1)?.value;

    expect(reply.ok).toBe(true);
    expect([last("tickerid"), last("prefixed")]).toEqual([0, 0]);
    expect(symbols).toEqual(["BTC-USDT-SWAP D"]);
  });

  test("name another exchange's ticker apart from the chart even when the tickers match", async () => {
    const { symbols } = await asked(
      `//@version=6
indicator("venues")
plot(request.security(syminfo.tickerid, "240", close), "own")
plot(request.security("OKX:BTCUSDT", "240", close), "okx")
plot(request.security("perpetual:BTCUSDT", "240", close), "perpetual")`,
      { symbol: "spot:BTCUSDT", syminfo: { prefix: "BINANCE" } },
    );

    expect(symbols).toEqual(["OKX:BTCUSDT 240", "perpetual:BTCUSDT 240", "spot:BTCUSDT 240"]);
  });

  test("leave request.security in strings and comments as written", async () => {
    const { reply } = await asked(
      `//@version=6
indicator("text")
// request.security("BINANCE:ETHUSDT", "D", close)
quoted = 'request.security("BINANCE:ETHUSDT", "D", close)'
plot(str.length(quoted), "length")`,
      okx,
    );

    expect(reply.result?.plots.find((plot) => plot.title === "length")?.points.at(-1)?.value).toBe(47);
  });
});
