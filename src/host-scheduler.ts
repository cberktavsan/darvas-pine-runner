// SPDX-License-Identifier: AGPL-3.0-only
// Which run each Web Worker executes, and when it stops. host.ts feeds it the page's messages
// and builds the workers; nothing here touches the DOM, so the tests drive it with fakes.
import type { DataRequest, DataResponse, RunReply, RunRequestMessage, RunnerToHost } from "./protocol";

/** Runs that execute at once, each in a worker of its own. */
const WORKER_POOL_SIZE = 2;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;
/** How long the embedder may take to answer one data request. */
const DATA_TIMEOUT_MS = 15_000;
const CANCELLED = "cancelled";
const OUT_OF_TIME = "script exceeded its time budget";

/** The parts of a Web Worker the scheduler uses. */
export interface ScriptWorker {
  postMessage(message: unknown, transfer: Transferable[]): void;
  terminate(): void;
}

/** What a worker tells the scheduler. `error` carries the message of an uncaught error. */
export interface WorkerEvents {
  message(data: RunReply | DataRequest): void;
  error(message: string): void;
}

export interface Timers {
  now(): number;
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  now: () => performance.now(),
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Job {
  request: RunRequestMessage;
  /** Who sent the run. Only they may cancel it or answer its data requests. */
  owner: unknown;
  post: (message: RunnerToHost) => void;
  /** Compute budget left; time spent waiting for the embedder's data does not count. */
  remainingMs: number;
  resumedAt: number;
  waitingForData: Map<string, unknown>;
}

interface Slot {
  worker: ScriptWorker | null;
  job: Job | null;
  timer: unknown;
}

const failure = (id: string, message: string): RunReply => ({
  type: "pine-runner:result",
  id,
  ok: false,
  error: { message },
});

export class RunScheduler {
  readonly #spawnWorker: (events: WorkerEvents) => ScriptWorker;
  readonly #timers: Timers;
  readonly #slots: Slot[];
  /** Runs waiting for a free worker, oldest first. */
  readonly #queue: Job[] = [];

  constructor(spawnWorker: (events: WorkerEvents) => ScriptWorker, timers: Timers = realTimers) {
    this.#spawnWorker = spawnWorker;
    this.#timers = timers;
    this.#slots = Array.from({ length: WORKER_POOL_SIZE }, () => ({ worker: null, job: null, timer: null }));
  }

  /** Starts the run on a free worker, or queues it behind the runs that wait. `post` answers it. */
  run(request: RunRequestMessage, owner: unknown, post: (message: RunnerToHost) => void): void {
    this.#queue.push({
      request,
      owner,
      post,
      remainingMs: Math.min(request.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
      resumedAt: 0,
      waitingForData: new Map(),
    });
    this.#pump();
  }

  /** Answers the owner's runs with this id as cancelled: waiting ones never start, running ones stop. */
  cancel(id: string, owner: unknown): void {
    const cancelled = (job: Job): boolean => job.request.id === id && job.owner === owner;
    for (const job of this.#queue.filter(cancelled)) {
      this.#queue.splice(this.#queue.indexOf(job), 1);
      job.post(failure(id, CANCELLED));
    }
    for (const slot of this.#slots) {
      if (slot.job && cancelled(slot.job)) this.#stop(slot, slot.job, CANCELLED);
    }
  }

  /** Hands the worker the answer to a data request its run is waiting for, when the run's owner sent it. */
  deliverData(response: DataResponse, owner: unknown): void {
    for (const slot of this.#slots) {
      const job = slot.job;
      if (!job || job.request.id !== response.runId || job.owner !== owner) continue;
      if (!this.#settleData(slot, job, response.requestId)) continue;
      slot.worker?.postMessage(response, []);
      return;
    }
  }

  #spawn(slot: Slot): ScriptWorker {
    // A terminated worker can still deliver a message it posted earlier; only the slot's current
    // worker is heard.
    const worker: ScriptWorker = this.#spawnWorker({
      message: (data) => {
        if (slot.worker === worker) this.#heard(slot, data);
      },
      error: (message) => {
        if (slot.worker !== worker) return;
        // No replacement boots here: a worker that crashes while it loads would crash again.
        worker.terminate();
        slot.worker = null;
        if (slot.job) this.#finish(slot, slot.job, failure(slot.job.request.id, message || "worker crashed"));
      },
    });
    return worker;
  }

  #heard(slot: Slot, data: RunReply | DataRequest): void {
    const job = slot.job;
    if (!job) return;
    if (data.type === "pine-runner:data-request") this.#forwardDataRequest(slot, job, data);
    else if (data.id === job.request.id) this.#finish(slot, job, data);
  }

  /** Kills the worker under a run, answers the run with `reason`, and boots the worker's replacement. */
  #stop(slot: Slot, job: Job, reason: string): void {
    slot.worker?.terminate();
    slot.worker = null;
    this.#finish(slot, job, failure(job.request.id, reason));
    // Booted now, not with the next run, so that run finds the worker loaded.
    slot.worker ??= this.#spawn(slot);
  }

  #finish(slot: Slot, job: Job, reply: RunReply): void {
    this.#stopTimer(slot);
    for (const dataTimer of job.waitingForData.values()) this.#timers.clear(dataTimer);
    job.waitingForData.clear();
    slot.job = null;
    job.post(reply);
    this.#pump();
  }

  #stopTimer(slot: Slot): void {
    if (slot.timer !== null) this.#timers.clear(slot.timer);
    slot.timer = null;
  }

  #startTimer(slot: Slot, job: Job): void {
    job.resumedAt = this.#timers.now();
    slot.timer = this.#timers.set(() => this.#stop(slot, job, OUT_OF_TIME), job.remainingMs);
  }

  #forwardDataRequest(slot: Slot, job: Job, message: DataRequest): void {
    if (message.runId !== job.request.id) return;
    if (job.waitingForData.size === 0) {
      this.#stopTimer(slot);
      job.remainingMs = Math.max(1, job.remainingMs - (this.#timers.now() - job.resumedAt));
    }
    const dataTimer = this.#timers.set(() => {
      this.#settleData(slot, job, message.requestId);
      const response: DataResponse = {
        type: "pine-runner:data-response",
        runId: message.runId,
        requestId: message.requestId,
        ok: false,
        error: "data request timed out",
      };
      slot.worker?.postMessage(response, []);
    }, DATA_TIMEOUT_MS);
    job.waitingForData.set(message.requestId, dataTimer);
    job.post(message);
  }

  #settleData(slot: Slot, job: Job, requestId: string): boolean {
    const dataTimer = job.waitingForData.get(requestId);
    if (dataTimer === undefined) return false;
    this.#timers.clear(dataTimer);
    job.waitingForData.delete(requestId);
    if (job.waitingForData.size === 0) this.#startTimer(slot, job);
    return true;
  }

  #pump(): void {
    while (this.#queue.length > 0) {
      const free = this.#slots.filter((slot) => !slot.job);
      // A worker that is already loaded starts the run sooner than one booted for it.
      const slot = free.find((candidate) => candidate.worker) ?? free[0];
      if (!slot) return;
      const worker = (slot.worker ??= this.#spawn(slot));
      const job = this.#queue.shift()!;
      slot.job = job;
      this.#startTimer(slot, job);
      const buffer = job.request.candlesBuffer;
      // Transferred, the packed bars reach the worker without a copy.
      worker.postMessage(job.request, buffer instanceof ArrayBuffer ? [buffer] : []);
    }
  }
}
