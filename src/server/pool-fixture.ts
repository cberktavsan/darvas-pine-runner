// SPDX-License-Identifier: AGPL-3.0-only
// Stands in for child.js in pool.test.ts: it boots, writes the ready line, and answers its one
// job with its process id and whether it was asked to warm up. The job "hang" never answers,
// "fail" exits with an error and "big" answers with 2 MB.
import { WARM_UP_ARG } from "./pool";

const warm = process.argv.includes(WARM_UP_ARG);
process.stdout.write("\n");
void Bun.stdin.text().then((job) => {
  if (job === "hang") setInterval(() => {}, 1_000);
  else if (job === "fail") process.exit(3);
  else if (job === "big") process.stdout.write("x".repeat(2 * 1024 * 1024));
  else process.stdout.write(`${JSON.stringify({ pid: process.pid, job, warm })}\n`);
});
