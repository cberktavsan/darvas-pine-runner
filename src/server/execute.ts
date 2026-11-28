// SPDX-License-Identifier: AGPL-3.0-only
// Runs one server request with the series it carries and reports the ones it lacks.
import type { FetchCandles } from "../provider";
import { runPine } from "../run";
import {
  isServerRunRequest,
  seriesKey,
  type SeriesQuery,
  type ServerRunRequest,
  type ServerRunResponse,
} from "./contract";

export async function executeServerRun(request: ServerRunRequest): Promise<ServerRunResponse> {
  const carried = new Map((request.series ?? []).map((item) => [seriesKey(item), item]));
  const needs: SeriesQuery[] = [];
  const fetchCandles: FetchCandles = async (query) => {
    const item = carried.get(seriesKey(query));
    if (item && "candles" in item) return item.candles;
    if (item) throw new Error(item.error);
    needs.push(query);
    throw new Error(`request.security: no data (${query.symbol}, ${query.timeframe})`);
  };

  const reply = await runPine(
    {
      type: "pine-runner:run",
      id: "server",
      source: request.source,
      candles: request.candles,
      timeframe: request.timeframe,
      ...(request.symbol === undefined ? {} : { symbol: request.symbol }),
      ...(request.syminfo === undefined ? {} : { syminfo: request.syminfo }),
      ...(request.inputs === undefined ? {} : { inputs: request.inputs }),
    },
    fetchCandles,
  );
  // A run that lacked a series is not a script error: the caller fetches it and tries again.
  if (needs.length > 0) return { ok: false, needs };
  if (reply.ok && reply.result) return { ok: true, result: reply.result };
  return { ok: false, error: reply.error ?? { message: "The script did not run" } };
}

/** A child's work without its pipes: the request's JSON text in, the answer's JSON text out. Never rejects. */
export async function answerServerRun(text: string): Promise<string> {
  let response: ServerRunResponse;
  try {
    const request: unknown = JSON.parse(text);
    response = isServerRunRequest(request)
      ? await executeServerRun(request)
      : { ok: false, error: { message: "Invalid run request" } };
  } catch (error) {
    response = { ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
  }
  return JSON.stringify(response);
}
