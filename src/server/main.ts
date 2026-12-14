// SPDX-License-Identifier: AGPL-3.0-only
// HTTP front of the server runner. It runs every script in a fresh child process that has no
// permissions, kills a child that exceeds its time budget, and limits how many run at once.
// Children boot ahead of the requests (pool.ts) and each one serves a single run. A request
// that waits for a run slot waits in its lane, and the interactive lane goes first (lanes.ts).
// Start it with scripts/serve.sh, which grants only what this process needs.
import type { ServerRunResponse, ServerRunTimings } from "./contract";
import { RunSlots, laneOf, type Lane } from "./lanes";
import { SandboxPool, WARM_UP_ARG, type RunOutcome, type SandboxProcess } from "./pool";

const PORT = Number(Deno.env.get("PINE_RUNNER_PORT") ?? 8787);
const HOST = Deno.env.get("PINE_RUNNER_HOST") ?? "127.0.0.1";
const TOKEN = Deno.env.get("PINE_RUNNER_TOKEN") ?? "";
const CHILD = Deno.env.get("PINE_RUNNER_CHILD") ?? "";
const MAX_CONCURRENT = Number(Deno.env.get("PINE_RUNNER_CONCURRENCY") ?? 2);
const WARM_SIZE = warmSize();
const MAX_WAITING = 32;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_ANSWER_BYTES = 64 * 1024 * 1024;
const RUN_TIMEOUT_MS = 10_000;
const BOOT_TIMEOUT_MS = 5_000;
const CHILD_HEAP_MB = 384;
const PINETS_SWITCH = "PINETS_DISABLE_LTF_SLICING";
const CRASHED = "The script crashed the runner";
const TIMED_OUT = `Script exceeded ${RUN_TIMEOUT_MS / 1000}s`;

if (TOKEN.length < 32 || !CHILD) {
  console.error("PINE_RUNNER_TOKEN (32+ characters) and PINE_RUNNER_CHILD are required");
  Deno.exit(1);
}

/**
 * How many booted children wait for jobs: PINE_RUNNER_WARM_SIZE, or four per run slot. A burst
 * larger than the pool boots the rest on the spot; a deeper pool costs each child's memory.
 */
function warmSize(): number {
  let setting: string | undefined;
  try {
    setting = Deno.env.get("PINE_RUNNER_WARM_SIZE");
  } catch {
    // A unit file written before this setting does not allow reading it; the default serves.
  }
  const size = Number(setting);
  return Number.isInteger(size) && size > 0 ? size : 4 * MAX_CONCURRENT;
}

function spawnChild(warm: boolean): SandboxProcess {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-prompt",
      "--no-config",
      "--no-remote",
      "--no-npm",
      // PineTS reads this one switch. The child starts with an empty environment, so the
      // permission exposes nothing; every other variable, and all else, stays denied.
      `--allow-env=${PINETS_SWITCH}`,
      `--v8-flags=--max-old-space-size=${CHILD_HEAP_MB}`,
      CHILD,
      ...(warm ? [WARM_UP_ARG] : []),
    ],
    clearEnv: true,
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  return {
    stdout: child.stdout,
    // The pool needs only the moment of exit; a failed wait for it counts as one.
    exited: child.status.catch(() => undefined),
    async send(job) {
      const writer = child.stdin.getWriter();
      await writer.write(job);
      await writer.close();
    },
    kill() {
      try {
        child.kill("SIGKILL");
      } catch {
        // Deno throws only when the child has exited already, which is what kill wants.
      }
    },
  };
}

// A burst as large as the pool never waits for a boot. Refilling it, as many children boot at
// once as there are run slots: the pool boots only while no script runs, so their CPU is free.
const pool = new SandboxPool({
  spawn: spawnChild,
  size: WARM_SIZE,
  boots: MAX_CONCURRENT,
  bootTimeoutMs: BOOT_TIMEOUT_MS,
  maxOutputBytes: MAX_ANSWER_BYTES,
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  Deno.addSignalListener(signal, () => {
    pool.close();
    Deno.exit(0);
  });
}

const slots = new RunSlots(MAX_CONCURRENT, MAX_WAITING);

function sameToken(given: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(TOKEN);
  let difference = a.length ^ b.length;
  for (let i = 0; i < b.length; i += 1) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The child's answer, or a crash when it wrote anything but a JSON object with `ok`. */
function parseAnswer(outcome: RunOutcome): ServerRunResponse {
  if (!outcome.ok) return { ok: false, error: { message: outcome.reason === "timeout" ? TIMED_OUT : CRASHED } };
  try {
    const answer: unknown = JSON.parse(new TextDecoder().decode(outcome.output));
    if (answer && typeof answer === "object" && typeof (answer as { ok?: unknown }).ok === "boolean") {
      // Timings come from this process only.
      delete (answer as { timingsMs?: unknown }).timingsMs;
      return answer as ServerRunResponse;
    }
  } catch {
    // A line that is not JSON came from a broken child: the crash answered below.
  }
  return { ok: false, error: { message: CRASHED } };
}

const tenths = (ms: number): number => Math.round(ms * 10) / 10;

async function run(body: Uint8Array, lane: Lane): Promise<Response> {
  const queued = performance.now();
  if (!(await slots.acquire(lane))) return json({ error: "BUSY" }, 503);
  try {
    const queueMs = performance.now() - queued;
    const { outcome, sandboxMs, runMs } = await pool.run(body, RUN_TIMEOUT_MS);
    if (!outcome.ok && outcome.reason === "unavailable") return json({ error: "NO_SANDBOX" }, 503);
    const serializing = performance.now();
    const text = JSON.stringify(parseAnswer(outcome));
    const timings: ServerRunTimings = {
      queueMs: tenths(queueMs),
      sandboxMs: tenths(sandboxMs),
      runMs: tenths(runMs),
      serializeMs: tenths(performance.now() - serializing),
    };
    // `text` is a JSON object; the timings go in before its closing brace, so that serializeMs
    // covers the whole answer without a second JSON.stringify of it.
    return new Response(`${text.slice(0, -1)},"timingsMs":${JSON.stringify(timings)}}`, {
      headers: { "content-type": "application/json" },
    });
  } finally {
    slots.release();
  }
}

async function handle(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (request.method === "GET" && pathname === "/health") {
    const waitingInteractive = slots.waiting("interactive");
    const waitingBackground = slots.waiting("background");
    return json({
      ok: true,
      running: slots.running,
      waiting: waitingInteractive + waitingBackground,
      idle: pool.idle,
      waitingInteractive,
      waitingBackground,
    });
  }
  if (request.method !== "POST" || pathname !== "/run") return json({ error: "NOT_FOUND" }, 404);
  if (!sameToken(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "")) {
    return json({ error: "UNAUTHORIZED" }, 401);
  }
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return json({ error: "TOO_LARGE" }, 413);
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > MAX_BODY_BYTES) return json({ error: "TOO_LARGE" }, 413);
  return run(body, laneOf(request.headers.get("x-pine-priority")));
}

Deno.serve({ hostname: HOST, port: PORT, onListen: () => console.log(`pine runner on ${HOST}:${PORT}`) }, handle);
