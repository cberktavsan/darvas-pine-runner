// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test";
import { absoluteLoopSteps } from "./loop-step";
import { runPine } from "./run";
import { syntheticCandles } from "./testing";

const noSeries = async () => {
  throw new Error("the loop script reads no other series");
};

// Counts the loop's iterations and sums the counters it visits, as TradingView would.
async function visits(header: string): Promise<{ count: unknown; sum: unknown }> {
  const reply = await runPine(
    {
      type: "pine-runner:run",
      id: "loop",
      source: `//@version=6
indicator("Loop")
count = 0
sum = 0
${header}
    count += 1
    sum += i
plot(count, "count")
plot(sum, "sum")`,
      candles: syntheticCandles(3),
      timeframe: "60",
    },
    noSeries,
  );
  const plots = reply.result?.plots;
  if (!plots) throw new Error(reply.error?.message ?? "no result");
  const last = (title: string) => plots.find((plot) => plot.title === title)?.points.at(-1)?.value;
  return { count: last("count"), sum: last("sum") };
}

describe("negative for-loop steps", () => {
  test("walk down, run once on equal bounds and count up, as in Pine", async () => {
    expect(await visits("for i = 2 to 0 by -1")).toEqual({ count: 3, sum: 3 });
    expect(await visits("for i = 0 to 0 by -1")).toEqual({ count: 1, sum: 0 });
    expect(await visits("for i = 0 to 2 by -1")).toEqual({ count: 3, sum: 3 });
    expect(await visits("step = -2\nfor i = 4 to 0 by step")).toEqual({ count: 3, sum: 6 });
  });

  test("rewrite only the step and keep comments and positive literals", () => {
    expect(absoluteLoopSteps("for i = n to 0 by -1 // back")).toBe("for i = n to 0 by math.abs(-1) // back");
    expect(absoluteLoopSteps("x = for i = 0 to 9 by 2")).toBe("x = for i = 0 to 9 by 2");
    expect(absoluteLoopSteps("for i = 0 to 9\nby = 1")).toBe("for i = 0 to 9\nby = 1");
  });
});
