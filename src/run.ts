// SPDX-License-Identifier: AGPL-3.0-only
// One Pine run, shared by the browser worker and the server child process.
import { Indicator, PineTS } from "pinets";
import { captureConsole } from "./console-capture";
import { upgradeLegacyPine } from "./legacy";
import { absoluteLoopSteps } from "./loop-step";
import type { RunReply, RunRequest } from "./protocol";
import { createProvider, type FetchCandles } from "./provider";
import { applyInputs, serializeContext, toRunError } from "./serialize";
import { declaredTimeframe, onChartBars, type ScriptTimeframe } from "./timeframe";
import { keepExchangePrefixes } from "./exchange-prefix";
import { rewriteFundamentals } from "./fundamentals";
import { explicitTrueRange } from "./true-range";
import { refuseUnsupported } from "./unsupported";

const MAX_LOOPS = 200_000;

/**
 * The bars a script runs on: the chart's, or for indicator(timeframe=...) that timeframe of the
 * chart symbol, asked of the embedder like a request.security series.
 */
async function scriptBars(
  request: RunRequest,
  frame: ScriptTimeframe | null,
  fetchCandles: FetchCandles,
): Promise<RunRequest> {
  if (!frame) return request;
  const query = { symbol: request.symbol ?? "UNKNOWN", timeframe: frame.timeframe };
  const candles = await fetchCandles(query).catch((error: unknown) => {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/^(?:request\.security: )+/u, "");
    throw new Error(`indicator(timeframe="${frame.timeframe}"): ${reason}`);
  });
  return { ...request, timeframe: frame.timeframe, candles };
}

/** Runs the script on the request's candles. Other series come from `fetchCandles`. */
export async function runPine(request: RunRequest, fetchCandles: FetchCandles): Promise<RunReply> {
  const started = performance.now();
  const upgrade = upgradeLegacyPine(request.source);
  const scriptOutput = captureConsole();
  let failures: string[] = [];
  try {
    refuseUnsupported(upgrade.source);
    const source = rewriteFundamentals(keepExchangePrefixes(upgrade.source, request.syminfo?.prefix));
    const indicator = new Indicator(explicitTrueRange(absoluteLoopSteps(source)));
    const inputWarnings = applyInputs(indicator, request.inputs);
    const frame = declaredTimeframe(indicator, request.timeframe);
    const bars = await scriptBars(request, frame, fetchCandles);
    const data = createProvider(bars, fetchCandles, frame ? 1 : 0);
    failures = data.failures;
    const pine = new PineTS(data.provider, request.symbol ?? "UNKNOWN", bars.timeframe);
    pine.setMaxLoops(MAX_LOOPS);
    // PineTS records alerts on the realtime bar only by default; the runner returns every bar's.
    pine.setAlertMode("all");
    const ctx = await pine.run(indicator);
    if (failures[0]) throw new Error(failures[0]);
    const result = serializeContext(ctx, indicator, {
      durationMs: performance.now() - started,
      upgradedFromVersion: upgrade.fromVersion,
      timeframe: bars.timeframe,
      inputWarnings,
      logs: scriptOutput.lines(),
    });
    return {
      type: "pine-runner:result",
      id: request.id,
      ok: true,
      result: frame ? onChartBars(result, frame, bars.candles, request.candles, request.timeframe) : result,
    };
  } catch (error) {
    return {
      type: "pine-runner:result",
      id: request.id,
      ok: false,
      // A missing series usually breaks the script later; the data failure is the real cause.
      error: toRunError(failures[0] ?? error, upgrade.lineOffset),
    };
  } finally {
    scriptOutput.restore();
  }
}
