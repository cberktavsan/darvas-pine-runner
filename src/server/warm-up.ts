// SPDX-License-Identifier: AGPL-3.0-only
// A fixed job a pooled server child runs while it boots, before its ready line. Without it the
// user's script is the first PineTS run in a fresh V8 and pays for compiling the lexer, the
// transpiler, the runtime and the serializer, over a third of that run. The job is a constant: no
// request data, no network, no series to fetch, and its answer is thrown away. It draws nothing:
// PineTS numbers labels, lines, boxes, tables, polylines and linefills with module counters it
// never resets, so a drawing here would shift the ids of the user's drawings.
import type { RunnerCandles } from "../protocol";
import type { ServerRunRequest } from "./contract";

const BARS = 100;
const HOUR_MS = 3_600_000;
const START_MS = 1_704_067_200_000;

const SOURCE = `//@version=6
indicator("Warm-up")
len = input.int(14, "Length", minval = 1)
fast = ta.ema(close, 12)
slow = ta.sma(close, 26)
r = ta.rsi(close, len)
[m, s, h] = ta.macd(close, 12, 26, 9)
upper = ta.sma(close, 20) + 2 * ta.stdev(close, 20)
var float peak = na
peak := math.max(nz(peak), high)
total = 0.0
for i = 0 to 4
    total += close[i]
cross = ta.crossover(fast, slow)
plot(r, "RSI", color = r > 70 ? color.red : color.green)
plot(h, "Histogram", style = plot.style_histogram)
plot(upper - total / 5, "Band")
hline(50)
plotshape(cross, "Cross", shape.triangleup, location.bottom)
bgcolor(r < 30 ? color.new(color.gray, 80) : na)
alertcondition(cross, "Cross", "Fast crossed slow")
if cross
    alert("cross " + str.tostring(close), alert.freq_once_per_bar)
if barstate.islast
    log.info("peak " + str.tostring(peak))`;

function candles(): RunnerCandles {
  const bars: RunnerCandles = { time: [], open: [], high: [], low: [], close: [], volume: [] };
  let price = 100;
  for (let i = 0; i < BARS; i += 1) {
    const next = 100 + 10 * Math.sin(i / 9) + ((i * 7919) % 13) / 20;
    bars.time.push(START_MS + i * HOUR_MS);
    bars.open.push(price);
    bars.high.push(Math.max(price, next) + 0.5);
    bars.low.push(Math.min(price, next) - 0.5);
    bars.close.push(next);
    bars.volume.push(1_000 + i);
    price = next;
  }
  return bars;
}

const request: ServerRunRequest = { source: SOURCE, candles: candles(), timeframe: "60", inputs: { len: 10 } };

/** The warm-up's request as the JSON text a child reads from stdin. */
export const WARM_UP_JOB = JSON.stringify(request);
