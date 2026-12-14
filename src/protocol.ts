// SPDX-License-Identifier: AGPL-3.0-only
// Message contract between a host page and the runner iframe.
// Every message carries a `type` prefixed with `pine-runner:`.

export const PROTOCOL_VERSION = 2;

export type ScalarInput = string | number | boolean;

/** Column-oriented OHLCV candles. `time` is the bar open time in milliseconds since epoch. */
export interface RunnerCandles {
  time: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
}

/** What the embedder knows about the chart's instrument, for `syminfo.*`. A missing field reads as na. */
export interface SymbolMetadata {
  /** Exchange prefix, as in `BINANCE:BTCUSDT`. */
  prefix?: string;
  description?: string;
  /** TradingView symbol type: "crypto", "forex", "cfd", "stock" and so on. */
  type?: string;
  basecurrency?: string;
  currency?: string;
  /** IANA timezone of the exchange. Default "Etc/UTC". */
  timezone?: string;
  /** TradingView session string. Default "24x7". */
  session?: string;
}

/** Numbers per bar in a packed candle buffer: time, open, high, low, close, volume. */
export const PINE_CANDLE_STRIDE = 6;
const ROW_BYTES = PINE_CANDLE_STRIDE * Float64Array.BYTES_PER_ELEMENT;

/** Candles as Float64 rows in one buffer, which postMessage can transfer instead of copying. */
export interface PackedCandles {
  readonly buffer: ArrayBuffer;
  /** Bars in the buffer. */
  readonly count: number;
}

export interface RunRequest {
  type: "pine-runner:run";
  id: string;
  source: string;
  candles: RunnerCandles;
  /**
   * The chart's bars packed with `packCandlesFloat64`. When a run carries them, with
   * `candleCount`, it reads these bars and `candles` may be empty or left out. An embedder that
   * names the buffer in postMessage's transfer list hands it over without a copy.
   */
  candlesBuffer?: ArrayBuffer;
  /** Bars in `candlesBuffer`. */
  candleCount?: number;
  /** TradingView timeframe string: "1", "5", "60", "240", "D", "W", "M". */
  timeframe: string;
  symbol?: string;
  syminfo?: SymbolMetadata;
  /**
   * Input overrides keyed by the Pine variable name (`len = input.int(...)` is keyed "len") or by
   * the declaration id (`in_0`) for an input that is not assigned to a variable. Unknown keys and
   * values the input rejects are skipped and reported in `warnings`.
   */
  inputs?: Record<string, ScalarInput>;
  /** Wall-clock budget for the run. The runner terminates the worker when exceeded. */
  timeoutMs?: number;
}

export interface InputMeta {
  id: string;
  varId: string;
  title: string;
  type: string;
  defval: unknown;
  /** The value this run used: the override from `inputs` when one was accepted, else `defval`. */
  value: unknown;
  minval?: number;
  maxval?: number;
  step?: number;
  /** Allowed values; an `input.enum` lists its titles. */
  options?: unknown[];
  group?: string;
  inline?: string;
  tooltip?: string;
  confirm?: boolean;
  /** Where TradingView shows the value: "all", "none", "data_window", "status_line" and so on. */
  display?: string;
}

export interface PlotPoint {
  time: number;
  /** Number for series plots, boolean for plotshape/plotchar, number[] for plotcandle/plotbar, null for na. */
  value: number | boolean | number[] | null;
  color?: string;
  /** Set where the bar's shape, location or height differ from the plot's options, as on every `plotarrow` bar. */
  shape?: string;
  location?: string;
  height?: number;
  /** A gradient `fill()` bar: the values and colours at its top and bottom, the value is null. */
  topValue?: number | null;
  bottomValue?: number | null;
  topColor?: string;
  bottomColor?: string;
  /** A `plotcandle` bar's own wick and border colours, present when the script coloured that bar, as `color` is. */
  wickColor?: string;
  borderColor?: string;
}

export interface PlotSeries {
  key: string;
  title: string;
  /** PineTS style token such as "line", "style_histogram", "hline", "fill", "shape", "char", "background", "barcolor", "candle". */
  style: string;
  options: Record<string, unknown>;
  points: PlotPoint[];
}

/** An `alertcondition()` that held on a bar, or an `alert()` call. Every bar counts, the last closed one included. */
export interface AlertEvent {
  /** "alertcondition" or "alert", as PineTS names the event. */
  type: string;
  id: string;
  /** Open time of the bar that raised it. */
  time: number;
  title?: string;
  message: string;
  freq?: string;
}

/** A line the script wrote with `log.*`, or that PineTS printed while running it. */
export interface LogLine {
  level: "info" | "warning" | "error";
  /** Open time of the bar that wrote it, when the line names one. */
  time?: number;
  message: string;
}

export interface StrategyTrade {
  /** Id of the entry order (`strategy.entry("Long", ...)` is "Long"). */
  entryId: string;
  direction: "long" | "short";
  quantity: number;
  entryTime: number;
  entryPrice: number;
  /** Absent while the trade is open. */
  exitId?: string;
  exitTime?: number;
  exitPrice?: number;
  profit?: number;
}

export interface StrategyResult {
  closedTrades: StrategyTrade[];
  openTrades: StrategyTrade[];
}

export interface RunResult {
  title: string;
  shortTitle: string;
  overlay: boolean;
  /** `format`, `precision` and `scale` of the declaration, present only when the script set them. */
  format?: string;
  precision?: number;
  scale?: string;
  inputs: InputMeta[];
  plots: PlotSeries[];
  /** Final state of label.*, line.*, box.*, table.*, polyline.* and linefill.* objects, as PineTS stores them (x in bar index unless xloc is bar_time). */
  labels: Record<string, unknown>[];
  lines: Record<string, unknown>[];
  boxes: Record<string, unknown>[];
  tables: Record<string, unknown>[];
  polylines: Record<string, unknown>[];
  /** A linefill carries copies of its two lines as `line1` and `line2`. */
  linefills: Record<string, unknown>[];
  alerts: AlertEvent[];
  logs: LogLine[];
  /** Present for a `strategy()` script. */
  strategy?: StrategyResult;
  warnings: string[];
  /** Original `//@version` when the runner rewrote a v1-v4 script to v5 before running it. */
  upgradedFromVersion: number | null;
  durationMs: number;
}

export interface RunError {
  message: string;
  line?: number;
  column?: number;
}

export interface ReadyMessage {
  type: "pine-runner:ready";
  protocol: typeof PROTOCOL_VERSION;
  pinets: string;
}

export interface RunReply {
  type: "pine-runner:result";
  id: string;
  ok: boolean;
  result?: RunResult;
  error?: RunError;
}

/**
 * Sent while a run is in progress when the script reads another symbol or timeframe
 * (`request.security`). The embedder answers with a DataResponse carrying the same ids.
 */
export interface DataRequest {
  type: "pine-runner:data-request";
  runId: string;
  requestId: string;
  symbol: string;
  /** TradingView timeframe string, as in RunRequest. */
  timeframe: string;
  /** Bar open time bounds in milliseconds, when the script's range is known. */
  from?: number;
  to?: number;
  limit?: number;
}

export interface DataResponse {
  type: "pine-runner:data-response";
  runId: string;
  requestId: string;
  ok: boolean;
  candles?: RunnerCandles;
  error?: string;
}

/**
 * Gives up a run. One still waiting never starts; one that is running stops at once. Either way
 * the runner answers it with the error "cancelled". A run that has already answered, or an id the
 * sender never ran, gets no answer. Only the window that sent a run can cancel it.
 */
export interface CancelRequest {
  type: "pine-runner:cancel";
  id: string;
}

/** A run whose bars arrive packed. */
export interface PackedRunRequest extends Omit<RunRequest, "candles" | "candlesBuffer" | "candleCount"> {
  candles?: RunnerCandles;
  candlesBuffer: ArrayBuffer;
  candleCount: number;
}

/** A run as it arrives: its bars as columns, packed in a buffer, or both. */
export type RunRequestMessage = RunRequest | PackedRunRequest;

export type HostToRunner = RunRequestMessage | DataResponse | CancelRequest;
export type RunnerToHost = ReadyMessage | RunReply | DataRequest;

export function isRunRequest(value: unknown): value is RunRequestMessage {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  // A run that names a buffer reads it, so a buffer that does not hold its bars refuses the run
  // even beside good columns.
  const packed = m.candlesBuffer !== undefined || m.candleCount !== undefined;
  return (
    m.type === "pine-runner:run" &&
    typeof m.id === "string" &&
    typeof m.source === "string" &&
    typeof m.timeframe === "string" &&
    (packed ? isPackedCandles(m.candlesBuffer, m.candleCount) : isCandles(m.candles))
  );
}

export function isCancelRequest(value: unknown): value is CancelRequest {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  return m.type === "pine-runner:cancel" && typeof m.id === "string";
}

export function isDataResponse(value: unknown): value is DataResponse {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  return (
    m.type === "pine-runner:data-response" &&
    typeof m.runId === "string" &&
    typeof m.requestId === "string" &&
    typeof m.ok === "boolean" &&
    (m.ok ? isCandles(m.candles) : true)
  );
}

export function isCandles(value: unknown): value is RunnerCandles {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  const columns = ["time", "open", "high", "low", "close", "volume"] as const;
  const lengths = columns.map((name) => (Array.isArray(c[name]) ? c[name].length : -1));
  return lengths[0]! > 0 && lengths.every((length) => length === lengths[0]);
}

/** Whether `buffer` holds `count` whole bars, and at least one. */
function isPackedCandles(buffer: unknown, count: unknown): boolean {
  return (
    buffer instanceof ArrayBuffer &&
    typeof count === "number" &&
    Number.isInteger(count) &&
    count > 0 &&
    count * ROW_BYTES <= buffer.byteLength
  );
}

/** Packs the bars every column has, so columns of unequal length lose their tail. */
export function packCandlesFloat64(candles: RunnerCandles): PackedCandles {
  const { time, open, high, low, close, volume } = candles;
  const count = Math.min(time.length, open.length, high.length, low.length, close.length, volume.length);
  const buffer = new ArrayBuffer(count * ROW_BYTES);
  const view = new Float64Array(buffer);
  for (let i = 0; i < count; i += 1) {
    const offset = i * PINE_CANDLE_STRIDE;
    view[offset] = time[i]!;
    view[offset + 1] = open[i]!;
    view[offset + 2] = high[i]!;
    view[offset + 3] = low[i]!;
    view[offset + 4] = close[i]!;
    view[offset + 5] = volume[i]!;
  }
  return { buffer, count };
}

/**
 * The packed bars as columns. It reads no more bars than the buffer holds whole, whatever
 * `count` says, and none for a count that is not a positive number.
 */
export function unpackCandlesFloat64(packed: PackedCandles): RunnerCandles {
  const rows = Math.floor(packed.buffer.byteLength / ROW_BYTES);
  const count = Math.max(0, Math.min(Math.floor(packed.count) || 0, rows));
  const view = new Float64Array(packed.buffer, 0, count * PINE_CANDLE_STRIDE);
  const candles: RunnerCandles = { time: [], open: [], high: [], low: [], close: [], volume: [] };
  for (let i = 0; i < count; i += 1) {
    const offset = i * PINE_CANDLE_STRIDE;
    candles.time.push(view[offset]!);
    candles.open.push(view[offset + 1]!);
    candles.high.push(view[offset + 2]!);
    candles.low.push(view[offset + 3]!);
    candles.close.push(view[offset + 4]!);
    candles.volume.push(view[offset + 5]!);
  }
  return candles;
}

const hasPackedCandles = (message: RunRequestMessage): message is PackedRunRequest =>
  message.candlesBuffer !== undefined && message.candleCount !== undefined;

/** The run with its bars as columns, unpacked from the buffer when the message carries one. */
export function withColumnCandles(message: RunRequestMessage): RunRequest {
  if (!hasPackedCandles(message)) return message;
  return { ...message, candles: unpackCandlesFloat64({ buffer: message.candlesBuffer, count: message.candleCount }) };
}
