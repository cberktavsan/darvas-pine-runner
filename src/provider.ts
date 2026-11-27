// SPDX-License-Identifier: AGPL-3.0-only
// The data source PineTS reads from. The chart series comes from the run request; any other
// symbol or timeframe (`request.security`) is asked of the embedding page, because the runner
// itself has no network access.
import { splitTickerModifier, type IProvider, type ISymbolInfo, type Kline } from "pinets";
import { heikinAshi, sameTimeframe, toPineTsCandles, type PineTsCandle } from "./candles";
import { KEPT_COLON } from "./exchange-prefix";
import { fundamentalsSeries } from "./fundamentals";
import type { DataRequest, RunRequest, RunnerCandles, SymbolMetadata } from "./protocol";

const MAX_DATA_REQUESTS = 12;

export type FetchCandles = (
  request: Omit<DataRequest, "type" | "runId" | "requestId">,
) => Promise<RunnerCandles>;

const bareSymbol = (tickerId: string): string => tickerId.slice(tickerId.lastIndexOf(":") + 1);
const prefixOf = (tickerId: string): string =>
  tickerId.includes(":") ? tickerId.slice(0, tickerId.lastIndexOf(":")) : "";

function toKlines(rows: PineTsCandle[]): Kline[] {
  return rows.map((row) => ({
    ...row,
    quoteAssetVolume: 0,
    numberOfTrades: 0,
    takerBuyBaseAssetVolume: 0,
    takerBuyQuoteAssetVolume: 0,
    ignore: 0,
  }));
}

function inRange(rows: Kline[], limit?: number, from?: number, to?: number): Kline[] {
  const bounded = rows.filter(
    (row) => (from === undefined || row.openTime >= from) && (to === undefined || row.openTime <= to),
  );
  return limit ? bounded.slice(-limit) : bounded;
}

/** The smallest price step visible in the closes, for `syminfo.mintick`. */
export function inferMintick(closes: number[]): number {
  let decimals = 0;
  for (const close of closes.slice(-200)) {
    const fraction = close.toString().split(".")[1];
    if (fraction && !/e/i.test(close.toString())) decimals = Math.max(decimals, fraction.length);
  }
  return 10 ** -Math.min(decimals, 8);
}

const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);

/** `syminfo.*` for a ticker. What the embedder did not say is na: "" for text, NaN for numbers. */
function symbolInfo(ticker: string, prefix: string, meta: SymbolMetadata, mintick: number): ISymbolInfo {
  const na = Number.NaN;
  return {
    ticker, tickerid: prefix ? `${prefix}:${ticker}` : ticker, prefix, root: ticker,
    description: text(meta.description, ticker), type: text(meta.type), main_tickerid: ticker,
    current_contract: "", isin: "", basecurrency: text(meta.basecurrency), currency: text(meta.currency),
    timezone: text(meta.timezone, "Etc/UTC"), country: "",
    mintick, pricescale: Math.round(1 / mintick), minmove: 1, pointvalue: 1, mincontract: na,
    session: text(meta.session, "24x7"), volumetype: "base", expiration_date: na,
    employees: na, industry: "", sector: "", shareholders: na,
    shares_outstanding_float: na, shares_outstanding_total: na,
    recommendations_buy: na, recommendations_buy_strong: na, recommendations_date: na,
    recommendations_hold: na, recommendations_sell: na, recommendations_sell_strong: na,
    recommendations_total: na, target_price_average: na, target_price_date: na,
    target_price_estimates: na, target_price_high: na, target_price_low: na, target_price_median: na,
  };
}

export interface RunProvider {
  provider: IProvider;
  /** Messages of data requests the embedder could not serve. */
  failures: string[];
}

/** `used` counts the data requests the run made before the provider existed. */
export function createProvider(request: RunRequest, fetchCandles: FetchCandles, used = 0): RunProvider {
  const symbol = request.symbol ?? "UNKNOWN";
  const chart = toPineTsCandles(request.candles, request.timeframe);
  const mintick = inferMintick(request.candles.close);
  const fetched = new Map<string, Promise<PineTsCandle[]>>();
  const failures: string[] = [];
  // PineTS stops a run at the first series that fails to load. A failed request resolves to no
  // bars instead, so the run goes on and one pass names every series the script reads; the
  // caller reports `failures` once the run returns.
  const failed = (message: string): PineTsCandle[] => {
    failures.push(message);
    return [];
  };

  // `ignore` is a fundamentals series the script reads with ignore_invalid_symbol: one the
  // embedder cannot serve is na, as on TradingView, and the run goes on without a failure.
  const series = (wanted: string, timeframe: string, limit?: number, from?: number, to?: number, ignore = false) => {
    const key = `${wanted}|${timeframe}|${limit ?? ""}|${from ?? ""}|${to ?? ""}`;
    let pending = fetched.get(key);
    if (!pending) {
      if (used + fetched.size >= MAX_DATA_REQUESTS) {
        return Promise.resolve(failed(`request.security: more than ${MAX_DATA_REQUESTS} data requests in one run`));
      }
      const query = { symbol: wanted, timeframe, ...(limit ? { limit } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) };
      pending = fetchCandles(query).then(
        (candles) => toPineTsCandles(candles, timeframe),
        (error: unknown) => (ignore ? [] : failed(error instanceof Error ? error.message : String(error))),
      );
      fetched.set(key, pending);
    }
    return pending;
  };

  // The chart's ticker, bare or under the chart's own prefix, is the chart's symbol, named the way
  // the embedder named it: the tickerid "BINANCE:BTCUSDT" of a "spot:BTCUSDT" chart reads
  // "spot:BTCUSDT" again. Any other ticker keeps its prefix (`OKX:BTCUSDT` on that chart,
  // `NASDAQ:AAPL`), which names the exchange the embedder reads it from.
  const chartTicker = bareSymbol(symbol);
  const chartPrefix = text(request.syminfo?.prefix).toUpperCase();
  const onChart = (ticker: string): string => {
    const prefix = prefixOf(ticker).toUpperCase();
    const own = bareSymbol(ticker) === chartTicker && (prefix === "" || prefix === chartPrefix);
    return own ? symbol : ticker;
  };
  const resolve = (ticker: string): string => (ticker === "" ? symbol : onChart(ticker));
  // PineTS hands over a ticker without its prefix, or with the colons `keepExchangePrefixes` kept.
  const splitTicker = (tickerId: string) => splitTickerModifier(tickerId.replaceAll(KEPT_COLON, ":"));

  const provider: IProvider = {
    configure() {},
    async getSymbolInfo(tickerId) {
      const wanted = resolve(splitTicker(tickerId).symbol);
      if (wanted !== symbol) return symbolInfo(bareSymbol(wanted), prefixOf(wanted), {}, mintick);
      const meta = request.syminfo ?? {};
      return symbolInfo(chartTicker, text(meta.prefix), meta, mintick);
    },
    // A ";heikinashi" ticker (ticker.heikinashi) is the plain series turned into Heikin Ashi bars.
    async getMarketData(tickerId, timeframe, limit, from, to) {
      const fundamentals = fundamentalsSeries(tickerId, onChart);
      if (fundamentals) {
        return toKlines(await series(fundamentals.symbol, timeframe, limit, from, to, fundamentals.ignore));
      }
      const { symbol: plain, modifier } = splitTicker(tickerId);
      const wanted = resolve(plain);
      const shape = modifier === "heikinashi" ? heikinAshi : (rows: PineTsCandle[]) => rows;
      if (wanted === symbol && sameTimeframe(timeframe, request.timeframe)) {
        return inRange(toKlines(shape(chart)), limit, from, to);
      }
      return toKlines(shape(await series(wanted, timeframe, limit, from, to)));
    },
  };
  return { provider, failures };
}
