// SPDX-License-Identifier: AGPL-3.0-only
// The pool with real child processes: Bun runs pool-fixture.ts in place of the Deno child.
import { afterEach, describe, expect, test } from "bun:test";
import { SandboxPool, type PoolOptions, type SandboxProcess } from "./pool";

const FIXTURE = new URL("./pool-fixture.ts", import.meta.url).pathname;
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function spawnBun(args: string[]): () => SandboxProcess {
  return () => {
    const child = Bun.spawn([process.execPath, ...args], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    return {
      stdout: child.stdout,
      exited: child.exited,
      async send(job) {
        child.stdin.write(job);
        await child.stdin.end();
      },
      kill: () => child.kill(9),
    };
  };
}

const pools: SandboxPool[] = [];
afterEach(() => {
  for (const pool of pools.splice(0)) pool.close();
});

function startPool(options: Partial<PoolOptions> = {}): SandboxPool {
  const pool = new SandboxPool({
    spawn: spawnBun([FIXTURE]),
    size: 2,
    bootTimeoutMs: 5_000,
    maxOutputBytes: 1024 * 1024,
    ...options,
  });
  pools.push(pool);
  return pool;
}

async function eventually(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await Bun.sleep(25);
  expect(condition()).toBe(true);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: the process is gone, which is what the caller asks about.
    return false;
  }
}

describe("SandboxPool", () => {
  test("runs every job in a process of its own that is killed afterwards", async () => {
    const pool = startPool();
    await eventually(() => pool.idle === 2);
    const pids: number[] = [];
    for (const job of ["a", "b", "c", "d"]) {
      const { outcome } = await pool.run(encode(job), 5_000);
      if (!outcome.ok) throw new Error(`expected an answer, got ${outcome.reason}`);
      const answer = JSON.parse(new TextDecoder().decode(outcome.output)) as { pid: number; job: string };
      expect(answer.job).toBe(job);
      pids.push(answer.pid);
    }
    expect(new Set(pids).size).toBe(4);
    await eventually(() => !pids.some(alive));
    // Replacements boot behind the runs, so the next jobs find children waiting again.
    await eventually(() => pool.idle === 2);
  });

  test("kills a child that runs past its time budget", async () => {
    const pool = startPool({ size: 1 });
    expect((await pool.run(encode("hang"), 300)).outcome).toEqual({ ok: false, reason: "timeout" });
  });

  test("counts a failed exit or an oversized answer as a crash", async () => {
    const pool = startPool();
    expect((await pool.run(encode("fail"), 5_000)).outcome).toEqual({ ok: false, reason: "crash" });
    expect((await pool.run(encode("big"), 5_000)).outcome).toEqual({ ok: false, reason: "crash" });
  });

  test("answers unavailable and backs off while children cannot boot", async () => {
    let spawns = 0;
    const spawn = spawnBun(["-e", "process.exit(0)"]);
    const pool = startPool({
      spawn: () => {
        spawns += 1;
        return spawn();
      },
    });
    expect((await pool.run(encode("a"), 5_000)).outcome).toEqual({ ok: false, reason: "unavailable" });
    await Bun.sleep(1_000);
    // Retries after 250 ms, 500 ms and so on: a handful of boots, not one after another.
    expect(spawns).toBeLessThan(8);
  });
});
