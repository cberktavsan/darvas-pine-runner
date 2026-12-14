// SPDX-License-Identifier: AGPL-3.0-only
// Child processes booted before the requests that use them. Each child serves exactly one job
// and is killed once its answer is in, so the pool moves only the boot (starting the runtime and
// loading the bundle) out of the request's wait. No child ever receives a second job.

/** The parts of a child process the pool uses. main.ts adapts Deno's, the tests adapt Bun's. */
export interface SandboxProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  /** Writes the job to stdin and closes it. */
  send(job: Uint8Array): Promise<void>;
  /** Resolves once the process has exited, and never rejects. */
  readonly exited: Promise<unknown>;
  /** Kills the process at once. Does nothing once it has exited. */
  kill(): void;
}

/**
 * A child's stdout is two lines. The first is empty and means its bundle has loaded and it waits
 * for its job; the second is its answer. JSON.stringify never writes a raw newline, so the first
 * newline after the answer ends it, and the pool need not wait for the child's exit (15 to 30 ms
 * in Deno).
 */
export const LINE_END = 0x0a;

/**
 * Asks a child to run its warm-up job (warm-up.ts) before its ready line. Children that will wait
 * in the pool get it; a child booted for a job already waiting does not, because there the
 * warm-up takes longer than it saves.
 */
export const WARM_UP_ARG = "--warm-up";

export type RunOutcome =
  | { ok: true; output: Uint8Array }
  /** `unavailable`: no child could boot, so the job never ran. */
  | { ok: false; reason: "timeout" | "crash" | "unavailable" };

export interface RunReport {
  outcome: RunOutcome;
  /** Time spent getting a booted child: near zero when one was waiting. */
  sandboxMs: number;
  /** From handing over the job until its answer arrived. */
  runMs: number;
}

export interface PoolOptions {
  /** `warm`: the child will wait in the pool, so it should run its warm-up (WARM_UP_ARG). */
  spawn: (warm: boolean) => SandboxProcess;
  /** How many booted children wait for jobs. */
  size: number;
  /** How many children boot at once to get there. */
  boots: number;
  /** A child that has not written its ready line by then is killed. */
  bootTimeoutMs: number;
  /** A child that writes a longer answer is killed and counts as crashed. */
  maxOutputBytes: number;
}

const RETRY_FIRST_MS = 250;
const RETRY_MAX_MS = 30_000;

class Sandbox {
  state: "booting" | "ready" | "dead" = "booting";
  readonly ready: Promise<boolean>;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  /** Answer bytes that arrived in the same chunk as the ready line. */
  #head: Uint8Array = new Uint8Array(0);

  constructor(
    readonly process: SandboxProcess,
    bootTimeoutMs: number,
  ) {
    this.#reader = process.stdout.getReader();
    void process.exited.then(() => {
      this.state = "dead";
    });
    this.ready = this.#awaitReady(bootTimeoutMs).then((ok) => {
      if (!ok) process.kill();
      this.state = ok && this.state !== "dead" ? "ready" : "dead";
      return ok;
    });
  }

  async #awaitReady(timeoutMs: number): Promise<boolean> {
    const timer = setTimeout(() => this.process.kill(), timeoutMs);
    try {
      for (;;) {
        const { done, value } = await this.#reader.read();
        if (done) return false;
        if (value.length === 0) continue;
        if (value[0] !== LINE_END) return false;
        this.#head = value.subarray(1);
        return true;
      }
    } catch {
      // The stdout of a child that died while booting can fail to read; it never became ready.
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The answer line, without its newline. Throws when stdout ends before the line does. */
  async readAnswer(maxBytes: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let chunk = this.#head; ; ) {
      const end = chunk.indexOf(LINE_END);
      const part = end === -1 ? chunk : chunk.subarray(0, end);
      size += part.length;
      if (size > maxBytes) throw new Error("answer too large");
      chunks.push(part);
      if (end !== -1) break;
      const next = await this.#reader.read();
      if (next.done) throw new Error("answer cut off");
      chunk = next.value;
    }
    const output = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }
    return output;
  }
}

export class SandboxPool {
  readonly #options: PoolOptions;
  /** Children booting or ready, oldest first. A taken child leaves this list for good. */
  #waiting: Sandbox[] = [];
  readonly #live = new Set<SandboxProcess>();
  #running = 0;
  #booting = 0;
  #failures = 0;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: PoolOptions) {
    this.#options = options;
    this.#fill();
  }

  /** Booted children waiting for a job. */
  get idle(): number {
    return this.#waiting.filter((sandbox) => sandbox.state === "ready").length;
  }

  /** Runs one job in a child of its own, which never outlives this call. */
  async run(job: Uint8Array, timeoutMs: number): Promise<RunReport> {
    this.#running += 1;
    try {
      const started = performance.now();
      const sandbox = await this.#acquire();
      const sandboxMs = performance.now() - started;
      if (!sandbox) return { outcome: { ok: false, reason: "unavailable" }, sandboxMs, runMs: 0 };
      const sent = performance.now();
      const outcome = await this.#runIn(sandbox, job, timeoutMs);
      return { outcome, sandboxMs, runMs: performance.now() - sent };
    } finally {
      this.#running -= 1;
      this.#fill();
    }
  }

  /** Kills every child, waiting or running, and boots no more. */
  close(): void {
    this.#closed = true;
    clearTimeout(this.#retry);
    for (const process of this.#live) process.kill();
  }

  /** A waiting child when there is one, else one booted now. Null when none could boot. */
  async #acquire(): Promise<Sandbox | null> {
    const waiting = this.#take();
    if (waiting && (await waiting.ready)) return waiting;
    if (this.#closed) return null;
    const fresh = this.#start(false);
    return fresh && (await fresh.ready) ? fresh : null;
  }

  /** Removes and returns the best waiting child: a ready one, else the one still booting. */
  #take(): Sandbox | undefined {
    this.#waiting = this.#waiting.filter((sandbox) => sandbox.state !== "dead");
    const index = this.#waiting.findIndex((sandbox) => sandbox.state === "ready");
    return this.#waiting.splice(index === -1 ? 0 : index, 1)[0];
  }

  async #runIn(sandbox: Sandbox, job: Uint8Array, timeoutMs: number): Promise<RunOutcome> {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      sandbox.process.kill();
    }, timeoutMs);
    try {
      const [, output] = await Promise.all([
        sandbox.process.send(job),
        sandbox.readAnswer(this.#options.maxOutputBytes),
      ]);
      return { ok: true, output };
    } catch {
      // A child that died or was killed before its answer ended, or that wrote too much.
      return { ok: false, reason: timedOut ? "timeout" : "crash" };
    } finally {
      clearTimeout(timer);
      sandbox.process.kill();
    }
  }

  #start(warm: boolean): Sandbox | null {
    let process: SandboxProcess;
    try {
      process = this.#options.spawn(warm);
    } catch {
      // The runtime could not start a process at all; callers treat it as a failed boot.
      return null;
    }
    const sandbox = new Sandbox(process, this.#options.bootTimeoutMs);
    this.#live.add(process);
    void process.exited.then(() => {
      this.#live.delete(process);
      // Replaces a child that finished its run, or a waiting one that died.
      this.#fill();
    });
    return sandbox;
  }

  /**
   * Boots children, `boots` at a time, until `size` wait, backing off while boots fail. It boots
   * only while no job runs: a boot beside a running script slowed the script by a third under a
   * 180% CPU quota, and with every slot busy it took the CPU the queued jobs were waiting for.
   */
  #fill(): void {
    if (this.#closed || this.#retry !== undefined || this.#running > 0) return;
    this.#waiting = this.#waiting.filter((sandbox) => sandbox.state !== "dead");
    while (this.#waiting.length < this.#options.size && this.#booting < this.#options.boots) {
      const sandbox = this.#start(true);
      if (!sandbox) {
        this.#backOff();
        return;
      }
      this.#booting += 1;
      this.#waiting.push(sandbox);
      void sandbox.ready.then((ok) => {
        this.#booting -= 1;
        if (ok) {
          this.#failures = 0;
          this.#fill();
        } else {
          this.#backOff();
        }
      });
    }
  }

  /** Children that boot side by side fail side by side; the first failure of a round sets its delay. */
  #backOff(): void {
    if (this.#retry !== undefined) return;
    this.#failures += 1;
    const delay = Math.min(RETRY_FIRST_MS * 2 ** (this.#failures - 1), RETRY_MAX_MS);
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.#fill();
    }, delay);
  }
}
