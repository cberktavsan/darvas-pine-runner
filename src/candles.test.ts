import { describe, expect, test } from "bun:test";
import { barCloseTime, heikinAshi, sameTimeframe, toPineTsCandles } from "./candles";
import { HOUR_MS, syntheticCandles } from "./testing";

describe("toPineTsCandles", () => {
  test("closes a bar when the next one opens and the last one a timeframe after it opened", () => {
    const rows = toPineTsCandles(syntheticCandles(2), "60");
    expect(rows[0]?.closeTime).toBe(rows[1]!.openTime);
    expect(rows[1]?.closeTime).toBe(rows[1]!.openTime + HOUR_MS);
  });
});

describe("barCloseTime", () => {
  test("reads every TradingView timeframe form", () => {
    const open = Date.UTC(2024, 0, 31);
    expect(barCloseTime(open, "30S")).toBe(open + 30_000);
    expect(barCloseTime(open, "90")).toBe(open + 90 * 60_000);
    expect(barCloseTime(open, "3D")).toBe(open + 3 * 24 * HOUR_MS);
    expect(barCloseTime(open, "2W")).toBe(open + 14 * 24 * HOUR_MS);
    expect(barCloseTime(Date.UTC(2024, 1, 1), "M")).toBe(Date.UTC(2024, 2, 1));
    expect(barCloseTime(Date.UTC(2024, 10, 1), "3M")).toBe(Date.UTC(2025, 1, 1));
  });

  test("treats D and 1D as the same timeframe", () => {
    expect(sameTimeframe("D", "1D")).toBe(true);
    expect(sameTimeframe("W", "1W")).toBe(true);
    expect(sameTimeframe("3D", "D")).toBe(false);
  });
});

describe("heikinAshi", () => {
  test("builds TradingView's Heikin Ashi bars", () => {
    const rows = toPineTsCandles(syntheticCandles(3), "60");
    const ha = heikinAshi(rows);
    const [first, second] = [rows[0]!, rows[1]!];
    expect(ha[0]?.open).toBeCloseTo((first.open + first.close) / 2, 12);
    expect(ha[0]?.close).toBeCloseTo((first.open + first.high + first.low + first.close) / 4, 12);
    expect(ha[1]?.open).toBeCloseTo((ha[0]!.open + ha[0]!.close) / 2, 12);
    expect(ha[1]?.high).toBe(Math.max(second.high, ha[1]!.open, ha[1]!.close));
    expect(ha[1]?.low).toBe(Math.min(second.low, ha[1]!.open, ha[1]!.close));
    expect(ha.map((row) => [row.openTime, row.closeTime, row.volume])).toEqual(
      rows.map((row) => [row.openTime, row.closeTime, row.volume]),
    );
  });
});
