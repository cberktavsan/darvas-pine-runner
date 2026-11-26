// SPDX-License-Identifier: AGPL-3.0-only
// Candles in the row form PineTS reads, plain or as Heikin Ashi.
import type { RunnerCandles } from "./protocol";

export interface PineTsCandle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const UNIT_MS: Record<string, number> = { S: 1_000, "": 60_000, D: 86_400_000, W: 604_800_000 };

/** "D" and "1D" name the same timeframe, as do "W" and "1W", "M" and "1M". */
export const sameTimeframe = (a: string, b: string): boolean =>
  a.replace(/^1(?=[DWM]$)/u, "") === b.replace(/^1(?=[DWM]$)/u, "");

/** Where a bar that opens at `openTime` ends, for any TradingView timeframe ("30S", "15", "3D", "2W", "M"). */
export function barCloseTime(openTime: number, timeframe: string): number {
  const match = /^(\d*)([SDWM]?)$/u.exec(timeframe);
  const count = Number(match?.[1] || 1);
  const unit = match?.[2] ?? "";
  if (unit !== "M") return openTime + count * UNIT_MS[unit]!;
  const open = new Date(openTime);
  return Date.UTC(
    open.getUTCFullYear(),
    open.getUTCMonth() + count,
    open.getUTCDate(),
    open.getUTCHours(),
    open.getUTCMinutes(),
  );
}

/** Rows for PineTS. A bar closes when the next one opens (TradingView's `time_close`); the last bar closes one timeframe after it opened. */
export function toPineTsCandles(candles: RunnerCandles, timeframe: string): PineTsCandle[] {
  const rows: PineTsCandle[] = [];
  for (let i = 0; i < candles.time.length; i += 1) {
    const openTime = candles.time[i]!;
    rows.push({
      openTime,
      closeTime: candles.time[i + 1] ?? barCloseTime(openTime, timeframe),
      open: candles.open[i]!,
      high: candles.high[i]!,
      low: candles.low[i]!,
      close: candles.close[i]!,
      volume: candles.volume[i]!,
    });
  }
  return rows;
}

/** TradingView's Heikin Ashi bars, seeded from the first row as TradingView seeds its first bar. */
export function heikinAshi(rows: PineTsCandle[]): PineTsCandle[] {
  const out: PineTsCandle[] = [];
  for (const row of rows) {
    const previous = out.at(-1);
    const close = (row.open + row.high + row.low + row.close) / 4;
    const open = previous ? (previous.open + previous.close) / 2 : (row.open + row.close) / 2;
    out.push({
      ...row,
      open,
      high: Math.max(row.high, open, close),
      low: Math.min(row.low, open, close),
      close,
    });
  }
  return out;
}
