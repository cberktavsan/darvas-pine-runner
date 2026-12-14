// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test";
import {
  PINE_CANDLE_STRIDE,
  isCancelRequest,
  isRunRequest,
  packCandlesFloat64,
  unpackCandlesFloat64,
  withColumnCandles,
  type RunRequest,
} from "./protocol";
import { syntheticCandles } from "./testing";

const candles = syntheticCandles(5);
const ROW_BYTES = PINE_CANDLE_STRIDE * 8;
const base = { type: "pine-runner:run", id: "run-1", source: "plot(close)", timeframe: "60" } as const;

describe("packed candles", () => {
  test("come back from the buffer as the columns that went in", () => {
    const packed = packCandlesFloat64(candles);
    expect(packed.count).toBe(5);
    expect(packed.buffer.byteLength).toBe(5 * ROW_BYTES);
    expect(unpackCandlesFloat64(packed)).toEqual(candles);
  });

  test("pack only the bars every column has", () => {
    const packed = packCandlesFloat64({ ...candles, volume: candles.volume.slice(0, 3) });
    expect(packed.count).toBe(3);
    expect(unpackCandlesFloat64(packed).close).toEqual(candles.close.slice(0, 3));
  });

  test("never read past the buffer, whatever the count says", () => {
    const { buffer } = packCandlesFloat64(candles);
    expect(unpackCandlesFloat64({ buffer, count: 1_000_000 })).toEqual(candles);
    expect(unpackCandlesFloat64({ buffer, count: 2 }).time).toEqual(candles.time.slice(0, 2));
    for (const count of [0, -3, Number.NaN]) {
      expect(unpackCandlesFloat64({ buffer, count }).time).toEqual([]);
    }
    // Two whole bars and a cut-off third, in a length no Float64Array could cover whole.
    const cut = buffer.slice(0, 2 * ROW_BYTES + 13);
    expect(unpackCandlesFloat64({ buffer: cut, count: 3 }).time).toEqual(candles.time.slice(0, 2));
  });
});

describe("isRunRequest", () => {
  test("accepts bars as columns, packed, or both", () => {
    const { buffer, count } = packCandlesFloat64(candles);
    const empty = { time: [], open: [], high: [], low: [], close: [], volume: [] };
    expect(isRunRequest({ ...base, candles })).toBe(true);
    expect(isRunRequest({ ...base, candlesBuffer: buffer, candleCount: count })).toBe(true);
    expect(isRunRequest({ ...base, candles: empty, candlesBuffer: buffer, candleCount: count })).toBe(true);
    expect(isRunRequest({ ...base, candles, candlesBuffer: buffer, candleCount: count })).toBe(true);
  });

  test("refuses a run without bars or with a buffer that does not hold its bars", () => {
    const { buffer, count } = packCandlesFloat64(candles);
    const malformed = [
      base,
      { ...base, candles: { ...candles, close: [] } },
      { ...base, candlesBuffer: buffer },
      { ...base, candleCount: count },
      { ...base, candlesBuffer: buffer, candleCount: count + 1 },
      { ...base, candlesBuffer: buffer, candleCount: 0 },
      { ...base, candlesBuffer: buffer, candleCount: 1.5 },
      { ...base, candlesBuffer: new Float64Array(buffer), candleCount: count },
      // Good columns do not excuse a bad buffer: the run would read the buffer.
      { ...base, candles, candlesBuffer: buffer, candleCount: count + 1 },
    ];
    for (const bad of malformed) expect(isRunRequest(bad)).toBe(false);
  });
});

describe("withColumnCandles", () => {
  test("reads the packed bars when a run carries them, else its columns", () => {
    const other = syntheticCandles(2, 60_000);
    const { buffer, count } = packCandlesFloat64(other);
    const columns: RunRequest = { ...base, candles };
    expect(withColumnCandles(columns).candles).toEqual(candles);
    expect(withColumnCandles({ ...base, candlesBuffer: buffer, candleCount: count }).candles).toEqual(other);
    expect(withColumnCandles({ ...columns, candlesBuffer: buffer, candleCount: count }).candles).toEqual(other);
  });
});

describe("isCancelRequest", () => {
  test("accepts a cancel with a run id only", () => {
    expect(isCancelRequest({ type: "pine-runner:cancel", id: "run-1" })).toBe(true);
    for (const bad of [null, { type: "pine-runner:cancel" }, { type: "pine-runner:cancel", id: 1 }, { ...base, candles }]) {
      expect(isCancelRequest(bad)).toBe(false);
    }
  });
});
