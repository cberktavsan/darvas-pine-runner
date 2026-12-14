// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test";
import { RunSlots, laneOf, type Lane } from "./lanes";

/** Asks for a slot and records, under `name`, when the request gets it or is refused. */
function ask(slots: RunSlots, lane: Lane, name: string, log: string[]): void {
  void slots.acquire(lane).then((granted) => log.push(granted ? name : `${name} refused`));
}

const settle = (): Promise<void> => Bun.sleep(0);

describe("RunSlots", () => {
  test("gives a free slot to interactive requests first, each lane in arrival order", async () => {
    const slots = new RunSlots(1, 8);
    const log: string[] = [];
    for (const [lane, name] of [
      ["background", "b1"],
      ["background", "b2"],
      ["interactive", "i1"],
      ["background", "b3"],
      ["interactive", "i2"],
    ] as const) {
      ask(slots, lane, name, log);
    }
    await settle();
    expect(log).toEqual(["b1"]);
    expect([slots.running, slots.waiting("interactive"), slots.waiting("background")]).toEqual([1, 2, 2]);

    for (let finished = 0; finished < 4; finished += 1) {
      slots.release();
      await settle();
    }
    expect(log).toEqual(["b1", "i1", "i2", "b2", "b3"]);
    slots.release();
    expect(slots.running).toBe(0);
  });

  test("refuses a background request when the queue is full", async () => {
    const slots = new RunSlots(1, 2);
    const log: string[] = [];
    for (const name of ["b1", "b2", "b3", "b4"]) ask(slots, "background", name, log);
    await settle();
    expect(log).toEqual(["b1", "b4 refused"]);
  });

  test("lets an interactive request into a full queue in place of the newest background one", async () => {
    const slots = new RunSlots(1, 2);
    const log: string[] = [];
    for (const name of ["b1", "b2", "b3"]) ask(slots, "background", name, log);
    ask(slots, "interactive", "i1", log);
    ask(slots, "interactive", "i2", log);
    // Nothing is left to displace: the queue holds interactive requests only.
    ask(slots, "interactive", "i3", log);
    await settle();
    expect(log).toEqual(["b1", "b3 refused", "b2 refused", "i3 refused"]);
    expect([slots.waiting("interactive"), slots.waiting("background")]).toEqual([2, 0]);

    slots.release();
    slots.release();
    await settle();
    expect(log.slice(-2)).toEqual(["i1", "i2"]);
  });
});

describe("laneOf", () => {
  test("reads interactive only from that exact word and treats the rest as background", () => {
    expect(laneOf("interactive")).toBe("interactive");
    expect(laneOf(" Interactive ")).toBe("interactive");
    for (const header of [null, "", "background", "urgent", "interactive, background"]) {
      expect(laneOf(header)).toBe("background");
    }
  });
});
