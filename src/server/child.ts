// SPDX-License-Identifier: AGPL-3.0-only
// One Pine run in its own Deno process. The server starts it with no permission at all: no
// network, no file system, no environment and no subprocess. It boots before its job arrives:
// it loads the bundle, runs the fixed warm-up job (warm-up.ts) when the pool asks for it, writes
// an empty line to stdout and waits. Then it reads one request from stdin, writes the response
// as one line and exits; the server kills it as soon as that line is in. It never runs a second
// request.
import { answerServerRun } from "./execute";
import { LINE_END, WARM_UP_ARG } from "./pool";
import { WARM_UP_JOB } from "./warm-up";

// stdout carries only the answer. runPine collects a script's console output into the result;
// anything printed outside a run goes to stderr, which the server drops.
console.log = console.info = console.debug = console.error;

/** A pipe may take fewer bytes than one write offers. */
async function writeAll(bytes: Uint8Array): Promise<void> {
  for (let offset = 0; offset < bytes.length; ) offset += await Deno.stdout.write(bytes.subarray(offset));
}

/** Reads stdin to its end. Plain reads take about a millisecond where a stream takes ten. */
async function readAll(): Promise<string> {
  const buffer = new Uint8Array(256 * 1024);
  const decoder = new TextDecoder();
  let text = "";
  for (let read = await Deno.stdin.read(buffer); read !== null; read = await Deno.stdin.read(buffer)) {
    text += decoder.decode(buffer.subarray(0, read), { stream: true });
  }
  return text + decoder.decode();
}

// So the job's run finds PineTS compiled; the warm-up's answer is thrown away.
if (Deno.args.includes(WARM_UP_ARG)) await answerServerRun(WARM_UP_JOB);
await writeAll(new Uint8Array([LINE_END]));
const answer = await answerServerRun(await readAll());
await writeAll(new TextEncoder().encode(`${answer}\n`));
Deno.exit(0);
