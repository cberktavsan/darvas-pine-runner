// SPDX-License-Identifier: AGPL-3.0-only
// Who gets the next run slot. A request names its lane in the `x-pine-priority` header:
// "interactive" for a run a person is waiting on, "background" for everything else.

export type Lane = "interactive" | "background";

/** The lane a request asked for. A missing header, or any other value, is background. */
export const laneOf = (header: string | null): Lane =>
  header?.trim().toLowerCase() === "interactive" ? "interactive" : "background";

/** Tells a waiting request that it has a run slot (true) or lost its place in the queue (false). */
type Waiter = (granted: boolean) => void;

export class RunSlots {
  readonly #slots: number;
  readonly #maxWaiting: number;
  #running = 0;
  readonly #waiting: Record<Lane, Waiter[]> = { interactive: [], background: [] };

  /** `slots` runs go on at once; at most `maxWaiting` requests, both lanes together, wait for one. */
  constructor(slots: number, maxWaiting: number) {
    this.#slots = slots;
    this.#maxWaiting = maxWaiting;
  }

  get running(): number {
    return this.#running;
  }

  waiting(lane: Lane): number {
    return this.#waiting[lane].length;
  }

  /**
   * Resolves true once the request has a run slot, false when it is refused. With the queue full
   * a background request is refused at once. An interactive one takes the place of the
   * background request that came last, which is refused in its stead, and is itself refused
   * only when everything that waits is interactive.
   */
  acquire(lane: Lane): Promise<boolean> {
    if (this.#running < this.#slots) {
      this.#running += 1;
      return Promise.resolve(true);
    }
    if (this.waiting("interactive") + this.waiting("background") >= this.#maxWaiting) {
      const displaced = lane === "interactive" ? this.#waiting.background.pop() : undefined;
      if (!displaced) return Promise.resolve(false);
      displaced(false);
    }
    return new Promise((resolve) => this.#waiting[lane].push(resolve));
  }

  /** Passes a finished run's slot to the next request: the oldest interactive one, else the oldest background one. */
  release(): void {
    const next = this.#waiting.interactive.shift() ?? this.#waiting.background.shift();
    // The slot passes straight to the next waiter, so `running` stays as it is.
    if (next) next(true);
    else this.#running -= 1;
  }
}
