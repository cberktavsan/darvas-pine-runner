// SPDX-License-Identifier: AGPL-3.0-only
// indicator(timeframe=..., timeframe_gaps=...): the script runs on that timeframe's bars of the
// chart symbol, and its values appear on the chart bars the way TradingView shows them. A script
// bar's value arrives when the bar closes, on the last chart bar inside it: on a higher timeframe
// the bar that completes it, on a lower one the last intrabar. With gaps (the default) the other
// chart bars are na and a bar still open when the chart ends shows nothing; without gaps every
// chart bar repeats the latest value, and the open bar's value shows on the last chart bar.
import type { Indicator } from "pinets";
import { barCloseTime, sameTimeframe } from "./candles";
import type { AlertEvent, PlotPoint, PlotSeries, RunResult, RunnerCandles } from "./protocol";

/** A named `timeframe` argument; only a script that has one pays for reading the declaration. */
const TIMEFRAME_ARGUMENT = /(?<![\w.])timeframe[ \t]*=(?!=)/u;
const TIMEFRAME_STRING = /^\d*[SDWM]?$/u;
const DRAWINGS = ["labels", "lines", "boxes", "tables", "polylines", "linefills"] as const;

export interface ScriptTimeframe {
  timeframe: string;
  gaps: boolean;
}

/** The timeframe the declaration asks for, or null when the script runs on the chart's own. */
export function declaredTimeframe(indicator: Indicator, chartTimeframe: string): ScriptTimeframe | null {
  if (typeof indicator.source !== "string" || !TIMEFRAME_ARGUMENT.test(indicator.source)) return null;
  if (indicator.getDeclarationType() !== "indicator") return null;
  const timeframe = indicator.prop.timeframe;
  // `timeframe.period` reads back as "period", and "" names the chart's timeframe.
  if (typeof timeframe !== "string" || timeframe === "" || !TIMEFRAME_STRING.test(timeframe)) return null;
  if (sameTimeframe(timeframe, chartTimeframe)) return null;
  return { timeframe, gaps: indicator.prop.timeframe_gaps !== false };
}

/** The last index of `sorted` whose value is at most `value`, or -1. */
function lastAtMost(sorted: number[], value: number): number {
  let low = 0;
  let high = sorted.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! <= value) low = middle + 1;
    else high = middle - 1;
  }
  return high;
}

/** Each script bar's open time and the chart bar its value appears on; -1 for one that closed before the chart's first bar. */
function arrivals(script: number[], frame: ScriptTimeframe, chart: number[], chartTimeframe: string): Map<number, number> {
  const chartEnd = barCloseTime(chart.at(-1)!, chartTimeframe);
  const out = new Map<number, number>();
  script.forEach((open, index) => {
    const close = script[index + 1] ?? barCloseTime(open, frame.timeframe);
    if (open >= chartEnd || (close > chartEnd && frame.gaps)) return;
    out.set(open, lastAtMost(chart, Math.min(close, chartEnd) - 1));
  });
  return out;
}

function onChartPlot(plot: PlotSeries, arrival: Map<number, number>, chart: number[], gaps: boolean): PlotSeries {
  const arrived: (PlotPoint | undefined)[] = new Array(chart.length);
  // Without gaps the first chart bars show the value known when the chart starts.
  let latest: PlotPoint | undefined;
  for (const point of plot.points) {
    const bar = arrival.get(point.time);
    if (bar === -1) latest = point;
    else if (bar !== undefined) arrived[bar] = point;
  }
  const points = chart.map((time, bar): PlotPoint => {
    latest = arrived[bar] ?? latest;
    const shown = gaps ? arrived[bar] : latest;
    return shown ? { ...shown, time } : { time, value: null };
  });
  return { ...plot, points };
}

/** The result of a run on the script's timeframe, moved onto the chart's bars. */
export function onChartBars(
  result: RunResult,
  frame: ScriptTimeframe,
  scriptCandles: RunnerCandles,
  chartCandles: RunnerCandles,
  chartTimeframe: string,
): RunResult {
  // TradingView refuses the argument in a script that draws; its x coordinates count script bars.
  if (DRAWINGS.some((kind) => result[kind].length > 0)) {
    throw new Error(
      `indicator(timeframe="${frame.timeframe}") cannot be used with labels, lines, boxes, tables, polylines or linefills, as on TradingView.`,
    );
  }
  const chart = chartCandles.time;
  const arrival = arrivals(scriptCandles.time, frame, chart, chartTimeframe);
  const alerts = result.alerts.flatMap((alert): AlertEvent[] => {
    const bar = arrival.get(alert.time);
    return bar === undefined || bar < 0 ? [] : [{ ...alert, time: chart[bar]! }];
  });
  return {
    ...result,
    plots: result.plots.map((plot) => onChartPlot(plot, arrival, chart, frame.gaps)),
    alerts,
  };
}
