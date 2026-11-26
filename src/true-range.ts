// SPDX-License-Identifier: AGPL-3.0-only
// The bare `ta.tr` variable is `ta.tr(false)` in Pine: na on the first bar, which has no previous
// close. PineTS 0.13 reads it as `ta.tr(true)` and gives high - low there, so the runner writes
// the call out. PineTS fixed it after 0.13.1; drop this once that release is on npm.
import { mask, unmask } from "./legacy";

const BARE_TR = /(?<![\w.])ta\.tr\b(?![ \t]*\()/gu;

export function explicitTrueRange(source: string): string {
  const masked = mask(source);
  const text = masked.text.replace(BARE_TR, "ta.tr(false)");
  return text === masked.text ? source : unmask({ text, parts: masked.parts });
}
