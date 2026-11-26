import { describe, expect, test } from "bun:test";
import { Indicator, PineTS } from "pinets";
import { toPineTsCandles } from "./candles";
import { applyInputs, serializeContext, toRunError } from "./serialize";
import { syntheticCandles as candles } from "./testing";

async function runScript(source: string, count = 80) {
  const indicator = new Indicator(source);
  const pine = new PineTS(toPineTsCandles(candles(count), "60"), "TEST", "60");
  const ctx = await pine.run(indicator);
  return serializeContext(ctx, indicator, { durationMs: 1, upgradedFromVersion: null, timeframe: "60" });
}

describe("serializeContext", () => {
  test("names the missing declaration when a script never calls indicator()", async () => {
    // TradingView's built-in ribbon pasted with its indicator() line commented out.
    await expect(
      runScript(`
//@version=6
//indicator("Moving Average Ribbon", overlay = true)
plot(ta.sma(close, 20), "MA")
`),
    ).rejects.toThrow("The script has no indicator() or strategy() declaration");
  });

  test("keeps plots, hlines, fills and shapes with their styles", async () => {
    const result = await runScript(`
//@version=6
indicator("RSI test", shorttitle="RT", overlay=false)
len = input.int(14, "Length", minval=1)
r = ta.rsi(close, len)
p1 = plot(r, "RSI", color=color.purple, linewidth=2)
p2 = plot(ta.sma(r, 5), "Signal", style=plot.style_stepline)
fill(p1, p2, color=color.new(color.blue, 90))
hline(70, "OB", color=color.gray, linestyle=hline.style_dashed)
plotshape(ta.crossover(r, 30), "Buy", style=shape.triangleup, location=location.belowbar, color=color.green)
bgcolor(r > 70 ? color.new(color.red, 85) : na)
`);
    expect(result.title).toBe("RSI test");
    expect(result.shortTitle).toBe("RT");
    expect(result.overlay).toBe(false);
    expect(result.inputs).toEqual([
      expect.objectContaining({
        varId: "len",
        title: "Length",
        type: "int",
        defval: 14,
        value: 14,
        minval: 1,
        display: "all",
      }),
    ]);
    const byKey = Object.fromEntries(result.plots.map((plot) => [plot.key, plot]));
    expect(byKey.RSI?.style).toBe("line");
    expect(byKey.RSI?.options).toMatchObject({ color: "#9C27B0", linewidth: 2 });
    expect(byKey.RSI?.points.at(-1)?.value).toBeNumber();
    expect(byKey.Signal?.style).toBe("style_stepline");
    expect(byKey.fill?.style).toBe("fill");
    expect(byKey.fill?.options).toMatchObject({ plot1: "RSI", plot2: "Signal" });
    expect(byKey.OB?.style).toBe("hline");
    expect(byKey.OB?.points.at(-1)?.value).toBe(70);
    expect(byKey.Buy?.style).toBe("shape");
    expect(byKey.Buy?.options).toMatchObject({ shape: "shape_triangle_up", location: "BelowBar" });
    expect(result.plots.find((plot) => plot.style === "background")?.key).toBe("bgcolor#0");
    expect(result.plots.some((plot) => plot.key.startsWith("__"))).toBe(false);
  });

  test("returns polylines and linefills as drawings", async () => {
    const result = await runScript(`
//@version=6
indicator("Shapes", overlay=true)
if barstate.islast
    l1 = line.new(bar_index - 10, low, bar_index, low)
    l2 = line.new(bar_index - 10, high, bar_index, high)
    linefill.new(l1, l2, color.new(color.blue, 80))
    pts = array.from(chart.point.from_index(bar_index - 5, low), chart.point.from_index(bar_index, high))
    polyline.new(pts, curved=true, line_color=color.orange)
plot(close)
`);
    expect(result.polylines).toHaveLength(1);
    expect(result.polylines[0]).toMatchObject({ curved: true, line_color: "#FF9800" });
    expect((result.polylines[0]?.points as unknown[]).length).toBe(2);
    expect(result.linefills).toHaveLength(1);
    expect(result.linefills[0]).toMatchObject({ color: "#2962FF33", line1: { x1: 69 }, line2: { x2: 79 } });
    expect(result.plots).toHaveLength(1);
  });

  test("keeps the per-bar direction and height of plotarrow", async () => {
    const result = await runScript(`
//@version=6
indicator("Arrows", overlay=true)
plotarrow(close - open, "arrow", colorup=color.teal, colordown=color.orange, maxheight=40)
plotshape(close > open, "up", shape.triangleup, location.belowbar)
`);
    const [arrow, shape] = result.plots;
    const shapes = new Set(arrow?.points.map((point) => point.shape));
    expect(shapes).toEqual(new Set(["shape_arrow_up", "shape_arrow_down"]));
    expect(arrow?.points.every((point) => typeof point.height === "number" && point.location)).toBe(true);
    // A plotshape bar repeats the plot's own options, so its points stay small.
    expect(shape?.points.some((point) => "shape" in point || "location" in point)).toBe(false);
  });

  test("keeps a gradient fill's bounds and colours on every bar", async () => {
    const result = await runScript(`
//@version=6
indicator("Gradient", overlay=true)
p1 = plot(close, "c")
p2 = plot(ta.sma(close, 20), "s")
fill(p1, p2, close, ta.sma(close, 20), color.new(color.green, 50), color.new(color.red, 50))
`);
    const last = result.plots.find((plot) => plot.style === "fill")?.points.at(-1);
    expect(last).toMatchObject({ value: null, topColor: "#4CAF5080", bottomColor: "#F2364580" });
    expect(last?.topValue).toBe(result.plots[0]!.points.at(-1)!.value as number);
    expect(last?.bottomValue).toBeNumber();
  });

  test("keeps each plotcandle bar's own wick and border colours, and leaves an na colour out", async () => {
    const result = await runScript(`
//@version=6
indicator("Candles", overlay=true)
up = close > open
plotcandle(open, high, low, close, "C", color.teal, wickcolor=up ? color.green : na, bordercolor=bar_index % 2 == 0 ? color.blue : color.orange)
`);
    const points = result.plots[0]!.points;
    const rising = points.find((_, index) => candles(80).close[index]! > candles(80).open[index]!);
    const falling = points.find((_, index) => candles(80).close[index]! <= candles(80).open[index]!);
    expect(rising).toMatchObject({ wickColor: "#4CAF50" });
    expect(falling).not.toHaveProperty("wickColor");
    expect(points.slice(0, 2).map((point) => point.borderColor)).toEqual(["#2962FF", "#FF9800"]);
  });

  test("names a declaration that uses variables and reports display settings the script set", async () => {
    const plain = await runScript('//@version=6\nindicator("Plain")\nplot(close)');
    expect(plain).not.toHaveProperty("format");
    expect(plain).not.toHaveProperty("precision");
    expect(plain).not.toHaveProperty("scale");

    const result = await runScript(`
//@version=6
const string SHORT = "VW"
indicator("Variable title", shorttitle=SHORT, format=format.percent, precision=2, scale=scale.left)
plot(close)
`);
    expect(result).toMatchObject({ title: "Variable title", shortTitle: "VW", format: "percent", precision: 2, scale: "left" });
  });

  test("refuses a declared timeframe the run did not use instead of drawing the wrong bars", async () => {
    // runPine reads the argument before the run; one it cannot read reaches this check.
    await expect(runScript('//@version=6\nindicator("HTF", timeframe="240")\nplot(close)')).rejects.toThrow(
      'indicator(timeframe=...) needs the timeframe written as a string, as in timeframe="240"',
    );
    const same = await runScript('//@version=6\nindicator("Same", timeframe="60")\nplot(close)');
    expect(same.title).toBe("Same");
  });

  test("returns the final state of labels, lines and boxes without deleted objects", async () => {
    const result = await runScript(`
//@version=6
indicator("Drawings", overlay=true)
var label old = na
if barstate.islast
    old := label.new(bar_index, high, "gone")
    label.delete(old)
    label.new(bar_index, low, "kept")
    line.new(bar_index - 5, low, bar_index, high, color=color.red, width=2)
    box.new(bar_index - 3, high, bar_index, low, text="b")
plot(close)
`);
    expect(result.labels.map((label) => label.text)).toEqual(["kept"]);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject({ x1: 74, x2: 79, width: 2, xloc: "bi" });
    expect(result.upgradedFromVersion).toBeNull();
    expect(result.boxes[0]).toMatchObject({ left: 76, right: 79, text: "b" });
  });

  test("returns force_overlay drawings with the others, not as a plot", async () => {
    // An oscillator in its own pane that puts its signal labels on the price chart.
    const result = await runScript(`
//@version=6
indicator("Pane", overlay=false)
plot(volume)
if bar_index % 10 == 0
    label.new(bar_index, low, "pane")
    label.new(bar_index, low, "price", force_overlay=true)
    line.new(bar_index - 1, low, bar_index, high, force_overlay=true)
if barstate.islast
    box.new(bar_index - 3, high, bar_index, low, force_overlay=true)
`);
    expect(result.plots).toHaveLength(1);
    expect(result.labels.filter((label) => label.text === "price")).toHaveLength(8);
    expect(result.labels).toHaveLength(16);
    expect(result.lines).toHaveLength(8);
    expect(result.boxes).toHaveLength(1);
  });

  test("turns NaN values into null points", async () => {
    const result = await runScript(`
//@version=6
indicator("NaN")
plot(ta.sma(close, 50), "SMA")
`);
    const sma = result.plots.find((plot) => plot.key === "SMA");
    expect(sma?.points[0]?.value).toBeNull();
    expect(sma?.points.at(-1)?.value).toBeNumber();
  });
});

describe("serializeInputs", () => {
  test("keeps group, inline, tooltip, confirm, display and enum options", async () => {
    const result = await runScript(`
//@version=6
indicator("Grouped")
enum Mode
    fast = "Fast mode"
    slow = "Slow mode"
len = input.int(14, "Length", group="Main", inline="row", tooltip="Bars", display=display.none)
mode = input.enum(Mode.fast, "Mode", group="Main", inline="row")
start = input.time(timestamp("2024-01-01"), "Start", confirm=true)
plot(ta.sma(close, len))
`);
    expect(result.inputs[0]).toMatchObject({ group: "Main", inline: "row", tooltip: "Bars", display: "none" });
    expect(result.inputs[1]).toMatchObject({ type: "enum", group: "Main", options: ["Fast mode", "Slow mode"] });
    expect(result.inputs[2]).toMatchObject({ type: "time", confirm: true });
  });
});

describe("applyInputs", () => {
  const source = `//@version=6
indicator("inputs")
len = input.int(14, "Length", minval=2, maxval=50)
mode = input.string("EMA", "Mode", options=["EMA", "SMA"])
src = input.source(close, "Source")
plot(ta.sma(src, len) + input.int(5, "Inline"), "v")`;

  test("applies valid overrides and reports the value each input used", async () => {
    const indicator = new Indicator(source);
    const skipped = applyInputs(indicator, { len: 7, mode: "SMA", src: "high", in_3: 9 });
    const pine = new PineTS(toPineTsCandles(candles(40), "60"), "TEST", "60");
    const result = serializeContext(await pine.run(indicator), indicator, {
      durationMs: 1,
      upgradedFromVersion: null,
      timeframe: "60",
      inputWarnings: skipped,
    });

    expect(skipped).toEqual([]);
    expect(result.inputs.map((input) => [input.varId || input.id, input.defval, input.value])).toEqual([
      ["len", 14, 7],
      ["mode", "EMA", "SMA"],
      ["src", "close", "high"],
      ["in_3", 5, 9],
    ]);
  });

  test("skips stale keys and rejected values without failing the run", () => {
    const indicator = new Indicator(source);
    const skipped = applyInputs(indicator, { removed: 1, len: 999, mode: "XXX", src: "low" });

    expect(skipped).toHaveLength(3);
    expect(skipped[0]).toContain('input "removed" ignored');
    expect(skipped[1]).toContain("above maxval 50");
    expect(indicator.input.len).toBe(14);
    expect(indicator.input.src).toBe("low");
  });
});

describe("toRunError", () => {
  test("extracts line and column from lexer messages", () => {
    expect(toRunError(new Error("Unexpected character '$' at 3:7"))).toEqual({
      message: "Unexpected character '$' at 3:7",
      line: 3,
      column: 7,
    });
  });

  test("passes other messages through", () => {
    expect(toRunError("boom")).toEqual({ message: "boom" });
  });

  test("subtracts lines the runner added above the source", () => {
    expect(toRunError(new Error("Unterminated string at 4:2"), 1)).toMatchObject({ line: 3 });
  });
});
