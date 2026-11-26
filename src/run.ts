// SPDX-License-Identifier: AGPL-3.0-only
// One Pine run, shared by the browser worker and the server child process.
import { Indicator, PineTS } from "pinets";
import { captureConsole } from "./console-capture";
import { upgradeLegacyPine } from "./legacy";
import { absoluteLoopSteps } from "./loop-step";
import type { RunReply, RunRequest } from "./protocol";
import { createProvider, type FetchCandles } from "./provider";
import { applyInputs, serializeContext, toRunError } from "./serialize";
import { explicitTrueRange } from "./true-range";
import { refuseUnsupported } from "./unsupported";

const MAX_LOOPS = 200_000;

/** Runs the script on the request's candles. Other series come from `fetchCandles`. */
export async function runPine(request: RunRequest, fetchCandles: FetchCandles): Promise<RunReply> {
  const started = performance.now();
  const upgrade = upgradeLegacyPine(request.source);
  const data = createProvider(request, fetchCandles);
  const scriptOutput = captureConsole();
  try {
    refuseUnsupported(upgrade.source);
    const indicator = new Indicator(explicitTrueRange(absoluteLoopSteps(upgrade.source)));
    const inputWarnings = applyInputs(indicator, request.inputs);
    const pine = new PineTS(data.provider, request.symbol ?? "UNKNOWN", request.timeframe);
    pine.setMaxLoops(MAX_LOOPS);
    // PineTS records alerts on the realtime bar only by default; the runner returns every bar's.
    pine.setAlertMode("all");
    const ctx = await pine.run(indicator);
    if (data.failures[0]) throw new Error(data.failures[0]);
    return {
      type: "pine-runner:result",
      id: request.id,
      ok: true,
      result: serializeContext(ctx, indicator, {
        durationMs: performance.now() - started,
        upgradedFromVersion: upgrade.fromVersion,
        timeframe: request.timeframe,
        inputWarnings,
        logs: scriptOutput.lines(),
      }),
    };
  } catch (error) {
    return {
      type: "pine-runner:result",
      id: request.id,
      ok: false,
      // A missing series usually breaks the script later; the data failure is the real cause.
      error: toRunError(data.failures[0] ?? error, upgrade.lineOffset),
    };
  } finally {
    scriptOutput.restore();
  }
}
