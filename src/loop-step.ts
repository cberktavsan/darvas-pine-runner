// SPDX-License-Identifier: AGPL-3.0-only
// Pine reads the `by` value of a `for` loop as a size: the loop counts up or down by comparing
// its bounds, so `for i = n to 0 by -1` is the common way to walk an array backwards. PineTS
// (0.10 to 0.13) adds the step when counting up and subtracts it when counting down, so a
// negative step runs the counter the wrong way until an array index fails. Wrapping the step in
// math.abs() gives PineTS the size Pine expects and leaves every line where it was.

const FOR_STEP =
  /^([ \t]*(?:[^\n=]*=[ \t]*)?for[ \t]+\w+[ \t]*=[^\n]*?[ \t]to[ \t][^\n]*?[ \t]by[ \t]+)([^\n]*?)([ \t]*(?:\/\/[^\n]*)?)$/gm;
const POSITIVE_NUMBER = /^\d+(?:\.\d*)?$/;

export function absoluteLoopSteps(source: string): string {
  return source.replace(FOR_STEP, (line, head: string, step: string, tail: string) =>
    step === "" || POSITIVE_NUMBER.test(step) ? line : `${head}math.abs(${step})${tail}`,
  );
}
