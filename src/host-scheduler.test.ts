// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test";
import { RunScheduler, type ScriptWorker, type Timers, type WorkerEvents } from "./host-scheduler";
import {
  packCandlesFloat64,
  type DataRequest,
  type DataResponse,
  type RunReply,
  type RunRequestMessage,
  type RunnerToHost,
} from "./protocol";
import { syntheticCandles } from "./testing";

class FakeWorker implements ScriptWorker {
  readonly received: { message: unknown; transfer: Transferable[] }[] = [];
  terminated = false;

  constructor(readonly events: WorkerEvents) {}

  postMessage(message: unknown, transfer: Transferable[]): void {
    this.received.push({ message, transfer });
  }

  terminate(): void {
    this.terminated = true;
  }

  /** Ids of the runs this worker was handed. */
  get runs(): string[] {
    return this.received.flatMap(({ message }) => {
      const run = message as RunRequestMessage;
      return run.type === "pine-runner:run" ? [run.id] : [];
    });
  }
}

/** A clock the test moves by hand. */
class FakeTimers implements Timers {
  #now = 0;
  #sequence = 0;
  readonly #pending = new Map<number, { at: number; callback: () => void }>();

  now(): number {
    return this.#now;
  }

  set(callback: () => void, delayMs: number): number {
    this.#sequence += 1;
    this.#pending.set(this.#sequence, { at: this.#now + delayMs, callback });
    return this.#sequence;
  }

  clear(handle: unknown): void {
    this.#pending.delete(handle as number);
  }

  advance(ms: number): void {
    this.#now += ms;
    for (const [handle, timer] of [...this.#pending]) {
      if (timer.at > this.#now || !this.#pending.delete(handle)) continue;
      timer.callback();
    }
  }
}

const EMBEDDER = { name: "embedder" };
const candles = syntheticCandles(3);

function setup() {
  const workers: FakeWorker[] = [];
  const timers = new FakeTimers();
  const posted: RunnerToHost[] = [];
  const scheduler = new RunScheduler((events) => {
    const worker = new FakeWorker(events);
    workers.push(worker);
    return worker;
  }, timers);
  const run = (id: string, extra: Partial<RunRequestMessage> = {}, owner: unknown = EMBEDDER): void => {
    const request = { type: "pine-runner:run", id, source: "plot(close)", candles, timeframe: "60", ...extra };
    scheduler.run(request as RunRequestMessage, owner, (message) => posted.push(message));
  };
  return { scheduler, workers, timers, posted, run };
}

const result = (id: string): RunReply => ({ type: "pine-runner:result", id, ok: true });
const cancelled = (id: string): RunReply => ({
  type: "pine-runner:result",
  id,
  ok: false,
  error: { message: "cancelled" },
});
const dataRequest = (runId: string, requestId: string): DataRequest => ({
  type: "pine-runner:data-request",
  runId,
  requestId,
  symbol: "ETHUSDT",
  timeframe: "D",
});
const dataResponse = (runId: string, requestId: string): DataResponse => ({
  type: "pine-runner:data-response",
  runId,
  requestId,
  ok: true,
  candles,
});

describe("RunScheduler", () => {
  test("runs two scripts at once and starts the next when a worker is free", () => {
    const { workers, posted, run } = setup();
    run("a");
    run("b");
    run("c");
    expect(workers.map((worker) => worker.runs)).toEqual([["a"], ["b"]]);

    workers[1]!.events.message(result("b"));
    expect(posted).toEqual([result("b")]);
    // The worker that answered takes the waiting run; the other still runs "a".
    expect(workers.map((worker) => worker.runs)).toEqual([["a"], ["b", "c"]]);
    expect(workers.some((worker) => worker.terminated)).toBe(false);
  });

  test("cancelling a running script kills its worker, answers at once and starts the next run", () => {
    const { scheduler, workers, timers, posted, run } = setup();
    for (const id of ["a", "b", "c"]) run(id, { timeoutMs: 60_000 });
    workers[0]!.events.message(dataRequest("a", "data-1"));
    posted.length = 0;

    scheduler.cancel("a", EMBEDDER);
    expect(workers[0]!.terminated).toBe(true);
    expect(posted).toEqual([cancelled("a")]);
    // "c" runs in a fresh worker while "b" goes on in its own.
    expect(workers.map((worker) => worker.runs)).toEqual([["a"], ["b"], ["c"]]);
    expect(workers[1]!.terminated).toBe(false);

    // Neither the killed worker's late answer nor the cancelled run's data timeout reaches anyone.
    workers[0]!.events.message(result("a"));
    timers.advance(20_000);
    expect(posted).toEqual([cancelled("a")]);
    expect(workers[2]!.received).toHaveLength(1);
    expect(workers[2]!.terminated).toBe(false);
  });

  test("cancelling a waiting run answers at once and never hands it to a worker", () => {
    const { scheduler, workers, posted, run } = setup();
    run("a");
    run("b");
    run("c");
    run("d");
    scheduler.cancel("c", EMBEDDER);
    expect(posted).toEqual([cancelled("c")]);

    workers[0]!.events.message(result("a"));
    expect(workers.map((worker) => worker.runs)).toEqual([["a", "d"], ["b"]]);
  });

  test("boots a replacement worker as soon as it kills one, and reuses it", () => {
    const { scheduler, workers, run } = setup();
    run("a");
    scheduler.cancel("a", EMBEDDER);
    expect(workers).toHaveLength(2);
    run("b");
    expect(workers).toHaveLength(2);
    expect(workers[1]!.runs).toEqual(["b"]);
  });

  test("lets only the sender of a run cancel it or answer its data requests", () => {
    const { scheduler, workers, posted, run } = setup();
    const stranger = { name: "another frame" };
    run("a");
    workers[0]!.events.message(dataRequest("a", "data-1"));

    scheduler.cancel("a", stranger);
    scheduler.deliverData(dataResponse("a", "data-1"), stranger);
    expect(workers[0]!.terminated).toBe(false);
    expect(workers[0]!.received).toHaveLength(1);

    scheduler.deliverData(dataResponse("a", "data-1"), EMBEDDER);
    expect(workers[0]!.received[1]?.message).toEqual(dataResponse("a", "data-1"));
    expect(posted).toEqual([dataRequest("a", "data-1")]);
  });

  test("kills a script that outruns its budget, not counting its wait for the embedder's data", () => {
    const { scheduler, workers, timers, posted, run } = setup();
    run("a", { timeoutMs: 1_000 });
    timers.advance(600);
    workers[0]!.events.message(dataRequest("a", "data-1"));
    // The embedder takes five seconds; the script has used 600 ms of its 1,000.
    timers.advance(5_000);
    scheduler.deliverData(dataResponse("a", "data-1"), EMBEDDER);
    timers.advance(300);
    expect(workers[0]!.terminated).toBe(false);

    timers.advance(100);
    expect(workers[0]!.terminated).toBe(true);
    expect(posted.at(-1)).toEqual({
      type: "pine-runner:result",
      id: "a",
      ok: false,
      error: { message: "script exceeded its time budget" },
    });
  });

  test("fails a data request the embedder leaves unanswered for 15 seconds", () => {
    const { workers, timers, run } = setup();
    run("a");
    workers[0]!.events.message(dataRequest("a", "data-1"));
    timers.advance(15_000);
    expect(workers[0]!.received[1]?.message).toMatchObject({
      type: "pine-runner:data-response",
      runId: "a",
      requestId: "data-1",
      ok: false,
    });
    expect(workers[0]!.terminated).toBe(false);
  });

  test("answers a run whose worker crashed and runs the next in a new worker", () => {
    const { workers, posted, run } = setup();
    run("a");
    workers[0]!.events.error("Uncaught RangeError: out of memory");
    expect(workers[0]!.terminated).toBe(true);
    expect(posted).toEqual([
      { type: "pine-runner:result", id: "a", ok: false, error: { message: "Uncaught RangeError: out of memory" } },
    ]);
    run("b");
    expect(workers[1]!.runs).toEqual(["b"]);
  });

  test("transfers packed candles to the worker instead of copying them", () => {
    const { workers, run } = setup();
    const packed = packCandlesFloat64(candles);
    run("a", { candlesBuffer: packed.buffer, candleCount: packed.count });
    run("b");
    expect(workers[0]!.received[0]!.transfer).toEqual([packed.buffer]);
    expect(workers[1]!.received[0]!.transfer).toEqual([]);
  });
});
