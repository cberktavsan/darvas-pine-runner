// SPDX-License-Identifier: AGPL-3.0-only
// Load test of the server runner. It starts the built server under Deno on loopback with a
// throwaway token, posts one burst of runs that are all in flight together, some of them
// interactive, and prints the server's own stage timings (`timingsMs`) as percentiles.
//
//   bun run build:server
//   PINE_RUNNER_WARM_SIZE=32 bun scripts/load-test.ts [--runs=50] [--interactive=10] [--bars=1000]
//       [--port=18787] [--dir=dist-server] [--queue-p99=200] [--sandbox-p50=5]
//
// It needs `deno` on the PATH. The server reads its PINE_RUNNER_* settings from this process's
// environment. The exit code is 1 when an interactive run is refused, when the interactive
// `queueMs` p99 passes --queue-p99, or when the `sandboxMs` p50 of all runs passes --sandbox-p50.
import type { ServerRunTimings } from "../src/server/contract";
import { syntheticCandles } from "../src/testing";

const options = { runs: 50, interactive: 10, bars: 1000, port: 18787, dir: "dist-server", "queue-p99": 200, "sandbox-p50": 5 };
type Option = keyof typeof options;
for (const argument of process.argv.slice(2)) {
  const [name, value] = argument.replace(/^--/u, "").split("=") as [Option, string | undefined];
  if (!(name in options) || value === undefined) throw new Error(`unknown argument ${argument}`);
  Object.assign(options, { [name]: typeof options[name] === "number" ? Number(value) : value });
}

const SOURCE = `//@version=6
indicator("Load test")
len = input.int(14, "Length", minval = 1)
basis = ta.sma(close, 20)
dev = 2 * ta.stdev(close, 20)
[macdLine, signalLine, histogram] = ta.macd(close, 12, 26, 9)
r = ta.rsi(close, len)
plot(r, "RSI", color = r > 70 ? color.red : color.green)
plot(histogram, "Histogram", style = plot.style_histogram)
plot(basis + dev, "Upper")
plot(basis - dev, "Lower")
hline(70)
hline(30)
alertcondition(ta.crossover(r, 70), "Overbought", "RSI crossed 70")`;

type Lane = "interactive" | "background";
interface Sample {
  lane: Lane;
  status: number;
  totalMs: number;
  timings?: ServerRunTimings;
}

const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
const origin = `http://127.0.0.1:${options.port}`;
const body = JSON.stringify({
  source: SOURCE,
  candles: syntheticCandles(options.bars),
  timeframe: "60",
  symbol: "LOADTEST",
  inputs: { len: 14 },
});

interface Health {
  running: number;
  waiting: number;
  idle: number;
}

async function health(): Promise<Health | null> {
  try {
    return (await (await fetch(`${origin}/health`)).json()) as Health;
  } catch {
    // The server is not listening yet.
    return null;
  }
}

/** Waits until the server listens and its pool of booted children has stopped growing. */
async function settled(): Promise<Health> {
  let last = -1;
  let stableSince = performance.now();
  for (const deadline = performance.now() + 60_000; performance.now() < deadline; await Bun.sleep(100)) {
    const now = await health();
    if (!now) continue;
    if (now.idle !== last) {
      last = now.idle;
      stableSince = performance.now();
    } else if (now.idle > 0 && performance.now() - stableSince >= 1_500) {
      return now;
    }
  }
  throw new Error("the server did not come up with booted children");
}

async function post(lane: Lane): Promise<Sample> {
  const started = performance.now();
  const response = await fetch(`${origin}/run`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-pine-priority": lane },
    body,
  });
  const answer = (await response.json()) as { ok?: boolean; timingsMs?: ServerRunTimings };
  const totalMs = performance.now() - started;
  if (response.status === 200 && answer.ok !== true) throw new Error(`a run failed: ${JSON.stringify(answer).slice(0, 300)}`);
  return { lane, status: response.status, totalMs, ...(answer.timingsMs ? { timings: answer.timingsMs } : {}) };
}

/** Nearest-rank percentile. */
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? Number.NaN;
}

const STAGES = ["queueMs", "sandboxMs", "runMs", "serializeMs", "totalMs"] as const;
type Stage = (typeof STAGES)[number];

function stage(samples: Sample[], name: Stage): number[] {
  return samples.flatMap((sample) => {
    if (name === "totalMs") return sample.status === 200 ? [sample.totalMs] : [];
    return sample.timings ? [sample.timings[name]] : [];
  });
}

function report(label: string, samples: Sample[]): void {
  const answered = samples.filter((sample) => sample.status === 200).length;
  console.log(`\n${label}: ${samples.length} sent, ${answered} answered, ${samples.length - answered} refused`);
  for (const name of STAGES) {
    const values = stage(samples, name);
    const cells = [50, 95, 99, 100].map((p) => percentile(values, p).toFixed(1).padStart(8));
    console.log(`  ${name.padEnd(12)} p50 ${cells[0]}  p95 ${cells[1]}  p99 ${cells[2]}  max ${cells[3]}`);
  }
}

const server = Bun.spawn(["scripts/serve.sh", options.dir], {
  env: { ...process.env, PINE_RUNNER_TOKEN: token, PINE_RUNNER_HOST: "127.0.0.1", PINE_RUNNER_PORT: String(options.port) },
  stdout: "ignore",
  stderr: "inherit",
});

let failed = false;
try {
  const before = await settled();
  console.log(`server ready: ${before.idle} booted children wait`);
  // Interactive runs are spread evenly through the burst, so they arrive among background runs.
  const every = Math.max(1, Math.floor(options.runs / Math.max(1, options.interactive)));
  const lanes = Array.from({ length: options.runs }, (_, index): Lane =>
    index % every === every - 1 && Math.floor(index / every) < options.interactive ? "interactive" : "background",
  );
  const samples = await Promise.all(lanes.map(post));
  const interactive = samples.filter((sample) => sample.lane === "interactive");
  report("interactive", interactive);
  report("background", samples.filter((sample) => sample.lane === "background"));
  report("all", samples);

  const queueP99 = percentile(stage(interactive, "queueMs"), 99);
  const sandboxP50 = percentile(stage(samples, "sandboxMs"), 50);
  const refused = interactive.filter((sample) => sample.status !== 200).length;
  const checks: [string, boolean][] = [
    [`interactive runs refused: ${refused} (limit 0)`, refused === 0],
    [`interactive queueMs p99: ${queueP99.toFixed(1)} (limit ${options["queue-p99"]})`, queueP99 <= options["queue-p99"]],
    [`sandboxMs p50 of all runs: ${sandboxP50.toFixed(1)} (limit ${options["sandbox-p50"]})`, sandboxP50 <= options["sandbox-p50"]],
  ];
  console.log("");
  for (const [text, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${text}`);
  failed = checks.some(([, ok]) => !ok);
} finally {
  server.kill("SIGTERM");
  await server.exited;
}
process.exit(failed ? 1 : 0);
