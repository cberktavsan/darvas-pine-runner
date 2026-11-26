import { describe, expect, test } from "bun:test";
import { runPine } from "./run";
import { syntheticCandles } from "./testing";
import { explicitTrueRange } from "./true-range";

describe("explicitTrueRange", () => {
  test("writes out the bare variable and leaves calls, strings and comments alone", () => {
    expect(explicitTrueRange('a = ta.tr\nb = ta.tr[1] + ta.tr(true)\nlabel.new(0, 0, "ta.tr") // ta.tr')).toBe(
      'a = ta.tr(false)\nb = ta.tr(false)[1] + ta.tr(true)\nlabel.new(0, 0, "ta.tr") // ta.tr',
    );
    expect(explicitTrueRange("x = ta.trix")).toBe("x = ta.trix");
  });

  test("gives na on the first bar, as Pine's ta.tr does", async () => {
    const reply = await runPine(
      {
        type: "pine-runner:run",
        id: "tr",
        source: '//@version=6\nindicator("tr")\nplot(ta.tr, "tr")\nplot(ta.tr[1], "prev")\nplot(ta.tr(true), "handled")',
        candles: syntheticCandles(5),
        timeframe: "60",
      },
      async () => {
        throw new Error("no other series");
      },
    );
    const [tr, prev, handled] = reply.result!.plots.map((plot) => plot.points.map((point) => point.value));
    expect(tr?.[0]).toBeNull();
    expect(tr?.[1]).toBeNumber();
    expect(prev?.[2]).toBe(tr?.[1]);
    expect(handled?.[0]).toBeNumber();
  });
});
