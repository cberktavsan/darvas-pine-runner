// SPDX-License-Identifier: AGPL-3.0-only
// Iframe entry: relays run requests from the embedding page to Web Workers, two at a time, and
// kills a worker when its script exceeds its budget or the embedder cancels the run.
// Inlined so a worker starts from a blob URL: a blob worker inherits this page's
// Content-Security-Policy, which is what keeps user scripts off the network on any static host.
import RunnerWorker from "./worker?worker&inline";
import { RunScheduler } from "./host-scheduler";
import {
  PROTOCOL_VERSION,
  isCancelRequest,
  isDataResponse,
  isRunRequest,
  type DataRequest,
  type RunReply,
} from "./protocol";

const pinetsVersion = __PINETS_VERSION__;

const scheduler = new RunScheduler((events) => {
  const worker = new RunnerWorker();
  worker.onmessage = (event: MessageEvent<RunReply | DataRequest>) => events.message(event.data);
  worker.onerror = (event) => events.error(event.message);
  return worker;
});

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  const source = event.source;
  if (!source) return;
  if (isDataResponse(event.data)) {
    scheduler.deliverData(event.data, source);
  } else if (isCancelRequest(event.data)) {
    scheduler.cancel(event.data.id, source);
  } else if (isRunRequest(event.data)) {
    const origin = event.origin === "null" ? "*" : event.origin;
    scheduler.run(event.data, source, (message) => (source as Window).postMessage(message, origin));
  }
});

window.parent.postMessage(
  { type: "pine-runner:ready", protocol: PROTOCOL_VERSION, pinets: pinetsVersion },
  "*",
);
