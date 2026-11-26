// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test";
import { syntheticCandles } from "../testing";
import { isServerRunRequest, type ServerRunRequest } from "./contract";
import { executeServerRun } from "./execute";

const candles = syntheticCandles(300);
const base = { candles, timeframe: "60", symbol: "BTCUSDT" };

describe("executeServerRun", () => {
  test("runs a script and returns its plots and inputs", async () => {
    const response = await executeServerRun({
      ...base,
      source: '//@version=5\nindicator("RSI")\nlen = input.int(14, "Length")\nplot(ta.rsi(close, len), "RSI")',
      inputs: { len: 7 },
    });
    if (!response.ok) throw new Error("expected a result");
    expect(response.result.title).toBe("RSI");
    expect(response.result.inputs[0]).toMatchObject({ varId: "len", value: 7 });
    expect(response.result.plots[0]?.points.length).toBe(300);
  });

  test("reports a script error with its position", async () => {
    const response = await executeServerRun({ ...base, source: '//@version=5\nindicator("X")\nplot(close $ 2)' });
    expect(response).toMatchObject({ ok: false, error: { line: 3 } });
  });

  test("asks for a series it lacks and uses it when the caller sends it", async () => {
    const source =
      '//@version=5\nindicator("HTF")\nd = request.security(syminfo.tickerid, "D", close)\nplot(d, "Daily")';
    const first = await executeServerRun({ ...base, source });
    if (first.ok || !("needs" in first)) throw new Error("expected needs");
    expect(first.needs[0]).toMatchObject({ symbol: "BTCUSDT" });

    const series = first.needs.map((need) => ({ ...need, candles: syntheticCandles(60, 86_400_000) }));
    const second = await executeServerRun({ ...base, source, series });
    if (!second.ok) throw new Error("expected a result");
    expect(second.result.plots[0]?.title).toBe("Daily");
  });

  test("asks for the declared timeframe's bars and returns values on the chart's bars", async () => {
    const source = '//@version=6\nindicator("Daily", timeframe="D")\nplot(close, "Close")';
    const first = await executeServerRun({ ...base, source });
    if (first.ok || !("needs" in first)) throw new Error("expected needs");
    expect(first.needs).toEqual([{ symbol: "BTCUSDT", timeframe: "D" }]);

    // Daily bars past the chart's end are left out, like the day still open when it ends.
    const daily = syntheticCandles(30, 86_400_000);
    const second = await executeServerRun({ ...base, source, series: [{ ...first.needs[0]!, candles: daily }] });
    if (!second.ok) throw new Error("expected a result");
    const points = second.result.plots[0]!.points;
    expect(points.map((point) => point.time)).toEqual(candles.time);
    // 300 hourly bars hold 12 whole days; each one shows on its last hour.
    expect(points[23]?.value).toBe(daily.close[0]!);
    expect(points.filter((point) => point.value !== null)).toHaveLength(12);
  });

  test("accepts only well-formed requests", () => {
    const request: ServerRunRequest = { ...base, source: "plot(close)" };
    expect(isServerRunRequest(request)).toBe(true);
    expect(isServerRunRequest({ ...request, series: [{ symbol: "X", timeframe: "D", candles }] })).toBe(true);
    expect(isServerRunRequest({ ...request, syminfo: { prefix: "OKX", currency: "USDT" } })).toBe(true);
    const malformed = [
      null,
      { ...request, source: 1 },
      { ...request, candles: {} },
      { ...request, series: [{}] },
      { ...request, syminfo: "OKX" },
    ];
    for (const bad of malformed) {
      expect(isServerRunRequest(bad)).toBe(false);
    }
  });
});
