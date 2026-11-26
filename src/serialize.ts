// SPDX-License-Identifier: AGPL-3.0-only
import type { Context, Indicator } from "pinets";
import { sameTimeframe } from "./candles";
import type {
  AlertEvent,
  InputMeta,
  LogLine,
  PlotPoint,
  PlotSeries,
  RunResult,
  ScalarInput,
} from "./protocol";
import { serializeStrategy } from "./strategy";

const DRAWING_KEYS = {
  labels: "__labels__",
  lines: "__lines__",
  boxes: "__boxes__",
  tables: "__tables__",
  polylines: "__polylines__",
  linefills: "__linefills__",
} as const;
const HIDDEN_PLOT_KEYS = new Set<string>(Object.values(DRAWING_KEYS));
// PineTS keeps drawings made with force_overlay=true under a second key, e.g. __labels_overlay__.
const overlayKey = (key: string): string => key.replace(/__$/u, "_overlay__");
for (const key of [...HIDDEN_PLOT_KEYS]) HIDDEN_PLOT_KEYS.add(overlayKey(key));
/** A script that alerts in a loop on every bar is cut to its newest events. */
const MAX_ALERTS = 5_000;

interface PineTsPoint {
  time: number;
  value: unknown;
  options?: Record<string, unknown>;
}

interface PineTsPlot {
  title?: string;
  options?: Record<string, unknown>;
  data?: PineTsPoint[];
}

/** What indicator() or strategy() declared, as PineTS keeps it. */
interface Declaration {
  title?: unknown;
  shorttitle?: unknown;
  overlay?: unknown;
  timeframe?: unknown;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function pointValue(raw: unknown): PlotPoint["value"] {
  if (typeof raw === "number") return finite(raw);
  if (typeof raw === "boolean") return raw;
  if (Array.isArray(raw)) return raw.map((item) => (typeof item === "number" ? item : NaN));
  return null;
}

/** A gradient fill() keeps its bounds and colours per bar. */
function gradient(options: Record<string, unknown>): Pick<PlotPoint, "topValue" | "bottomValue" | "topColor" | "bottomColor"> {
  const { top_value: top, bottom_value: bottom, top_color: topColor, bottom_color: bottomColor } = options;
  if (typeof topColor !== "string" || typeof bottomColor !== "string") return {};
  return { topValue: finite(top), bottomValue: finite(bottom), topColor, bottomColor };
}

const colorOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** A bar's colour, and a plotcandle bar's wick and border colours. */
function colors(options: Record<string, unknown>): Pick<PlotPoint, "color" | "wickColor" | "borderColor"> {
  const color = colorOf(options.color);
  const wickColor = colorOf(options.wickcolor);
  const borderColor = colorOf(options.bordercolor);
  return { ...(color ? { color } : {}), ...(wickColor ? { wickColor } : {}), ...(borderColor ? { borderColor } : {}) };
}

/**
 * A point keeps its colours, and the shape, location and height where they differ from the
 * plot's (plotarrow sets them per bar).
 */
function serializePoint(point: PineTsPoint, plotOptions: Record<string, unknown>): PlotPoint {
  const options = point.options ?? {};
  const out: PlotPoint = { time: point.time, value: pointValue(point.value), ...colors(options), ...gradient(options) };
  const { shape, location, height } = options;
  if (typeof shape === "string" && shape !== plotOptions.shape) out.shape = shape;
  if (typeof location === "string" && location !== plotOptions.location) out.location = location;
  if (typeof height === "number" && height !== plotOptions.height) out.height = height;
  return out;
}

function serializePlot(key: string, plot: PineTsPlot): PlotSeries {
  const options = { ...(plot.options ?? {}) };
  const style = typeof options.style === "string" ? options.style : "line";
  delete options.style;
  return {
    key,
    title: typeof plot.title === "string" ? plot.title : key,
    style,
    options,
    points: (plot.data ?? []).map((point) => serializePoint(point, options)),
  };
}

/** Drawing objects live in the value of the last data point of their hidden plot. */
function finalDrawings(plot: PineTsPlot | undefined): Record<string, unknown>[] {
  const last = plot?.data?.at(-1)?.value;
  if (!Array.isArray(last)) return [];
  return last.filter(
    (item): item is Record<string, unknown> =>
      !!item && typeof item === "object" && (item as Record<string, unknown>)._deleted !== true,
  );
}

function drawings(plots: Record<string, PineTsPlot>, key: string): Record<string, unknown>[] {
  return [...finalDrawings(plots[key]), ...finalDrawings(plots[overlayKey(key)])];
}

/**
 * Applies the embedder's input overrides. A saved override can outlive the input it was made for
 * (the script was edited) or fall outside new bounds, so a rejected one is skipped, not fatal.
 */
export function applyInputs(
  indicator: Indicator,
  inputs: Record<string, ScalarInput> | undefined,
): string[] {
  const skipped: string[] = [];
  for (const [key, value] of Object.entries(inputs ?? {})) {
    try {
      indicator.input[key] = value;
    } catch (error) {
      skipped.push(`input "${key}" ignored: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return skipped;
}

const INPUT_TEXT_FIELDS = ["group", "inline", "tooltip", "display"] as const;

export function serializeInputs(indicator: Indicator): InputMeta[] {
  return indicator.getInputsMeta().map((meta) => {
    const m = meta as unknown as Record<string, unknown>;
    const id = String(m.id ?? "");
    const varId = String(m.varId ?? "");
    const out: InputMeta = {
      id,
      varId,
      title: String(m.title ?? m.name ?? ""),
      type: String(m.type ?? "unknown"),
      defval: m.defval,
      value: (indicator.input as Record<string, unknown>)[varId || id],
    };
    if (typeof m.minval === "number") out.minval = m.minval;
    if (typeof m.maxval === "number") out.maxval = m.maxval;
    if (typeof m.step === "number") out.step = m.step;
    if (Array.isArray(m.options)) out.options = m.options;
    for (const field of INPUT_TEXT_FIELDS) {
      const value = m[field];
      if (typeof value === "string") out[field] = value;
    }
    if (typeof m.confirm === "boolean") out.confirm = m.confirm;
    return out;
  });
}

// Reading the declaration's arguments parses the script once more, 3 to 7 ms for 300 lines, so
// only a script that names one of them pays for it.
const DISPLAY_ARGUMENT = /\b(?:format|precision|scale)\b/u;

/**
 * The declaration's `format`, `precision` and `scale` when the script set them. PineTS fills in
 * defaults (precision 10, for one), so a value equal to the default is left out.
 */
function displaySettings(indicator: Indicator): Pick<RunResult, "format" | "precision" | "scale"> {
  if (typeof indicator.source !== "string" || !DISPLAY_ARGUMENT.test(indicator.source)) return {};
  const defaults = new Map(indicator.getPropsMeta().map((prop) => [prop.name, prop.defval]));
  const set = (name: string): unknown => {
    const value = indicator.prop[name];
    return value === defaults.get(name) ? undefined : value;
  };
  const format = set("format");
  const precision = set("precision");
  const scale = set("scale");
  return {
    ...(typeof format === "string" ? { format } : {}),
    ...(typeof precision === "number" ? { precision } : {}),
    ...(typeof scale === "string" ? { scale } : {}),
  };
}

/** indicator() or strategy(); Pine itself refuses a script that calls neither. */
function declarationOf(ctx: Context, runTimeframe: string): Declaration {
  const declaration = (ctx.indicator ?? ctx.strategy?.config) as Declaration | undefined;
  if (!declaration) {
    throw new Error("The script has no indicator() or strategy() declaration. Add one before the first plot.");
  }
  const timeframe = text(declaration.timeframe);
  // The runner reads the argument from the source before the run (src/timeframe.ts). One it could
  // not read, such as a variable, would leave the script on the wrong bars without a word.
  if (timeframe !== "" && !sameTimeframe(timeframe, runTimeframe)) {
    throw new Error(
      `indicator(timeframe=...) needs the timeframe written as a string, as in timeframe="${timeframe}".`,
    );
  }
  return declaration;
}

function serializeAlerts(alerts: Context["alerts"]): AlertEvent[] {
  return alerts.slice(-MAX_ALERTS).map((alert) => ({
    type: alert.type,
    id: alert.id,
    time: alert.time,
    message: text(alert.message),
    ...(typeof alert.title === "string" ? { title: alert.title } : {}),
    ...(typeof alert.freq === "string" ? { freq: alert.freq } : {}),
  }));
}

export interface SerializeMeta {
  durationMs: number;
  upgradedFromVersion: number | null;
  /** The timeframe the script ran on, which its indicator(timeframe=...) argument must match. */
  timeframe: string;
  inputWarnings?: string[];
  logs?: LogLine[];
}

export function serializeContext(ctx: Context, indicator: Indicator, meta: SerializeMeta): RunResult {
  const plots = ctx.plots as Record<string, PineTsPlot>;
  const declaration = declarationOf(ctx, meta.timeframe);
  const strategy = ctx.strategy ? serializeStrategy(ctx.strategy) : undefined;
  return {
    title: text(declaration.title),
    shortTitle: text(declaration.shorttitle),
    overlay: declaration.overlay === true,
    ...displaySettings(indicator),
    inputs: serializeInputs(indicator),
    plots: Object.entries(plots)
      .filter(([key]) => !HIDDEN_PLOT_KEYS.has(key))
      .map(([key, plot]) => serializePlot(key, plot)),
    labels: drawings(plots, DRAWING_KEYS.labels),
    lines: drawings(plots, DRAWING_KEYS.lines),
    boxes: drawings(plots, DRAWING_KEYS.boxes),
    tables: drawings(plots, DRAWING_KEYS.tables),
    polylines: drawings(plots, DRAWING_KEYS.polylines),
    linefills: drawings(plots, DRAWING_KEYS.linefills),
    alerts: serializeAlerts(ctx.alerts),
    logs: meta.logs ?? [],
    ...(strategy ? { strategy } : {}),
    warnings: [...(meta.inputWarnings ?? []), ...ctx.warnings.map((warning) => warning.message)],
    upgradedFromVersion: meta.upgradedFromVersion,
    durationMs: meta.durationMs,
  };
}

const LOCATION_PATTERN = /\bat (\d+):(\d+)\b/u;

/** `lineOffset` is the number of lines the runner added above the user's source. */
export function toRunError(
  error: unknown,
  lineOffset = 0,
): { message: string; line?: number; column?: number } {
  const message = error instanceof Error ? error.message : String(error);
  const location = LOCATION_PATTERN.exec(message);
  if (!location) return { message };
  return {
    message,
    line: Math.max(1, Number(location[1]) - lineOffset),
    column: Number(location[2]),
  };
}
