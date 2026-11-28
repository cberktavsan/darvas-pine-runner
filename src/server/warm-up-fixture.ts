// SPDX-License-Identifier: AGPL-3.0-only
// Stands in for child.js in warm-up.test.ts: a fresh process that answers the job on stdin with
// the child's code, after the warm-up job when its arguments ask for it as a child's do.
import { answerServerRun } from "./execute";
import { WARM_UP_ARG } from "./pool";
import { WARM_UP_JOB } from "./warm-up";

console.log = console.info = console.debug = console.error;
if (process.argv.includes(WARM_UP_ARG)) await answerServerRun(WARM_UP_JOB);
process.stdout.write(`${await answerServerRun(await Bun.stdin.text())}\n`);
