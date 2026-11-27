// SPDX-License-Identifier: AGPL-3.0-only
// PineTS keeps only the text between a request.security ticker's first and second `:`, so
// "BINANCE:BTCUSDT" would reach the provider as "BTCUSDT" and the exchange the script named would
// be lost. Before PineTS runs, this module wraps the symbol of each request.security and
// request.security_lower_tf call so that its colons travel as `~`, and the provider puts them back.
// The chart's own prefix keeps its colon, so PineTS still serves syminfo.tickerid on the chart's
// timeframe from the chart.
import { mask, matchingParen, parseArg, splitArgs, unmask } from "./legacy";

/** What a colon of a request.security symbol travels as, between this rewrite and the provider. */
export const KEPT_COLON = "~";
const CALL = /(?<![\w.])request\.security(?:_lower_tf)?[ \t]*\(/gu;
/** A prefix that can stand in a Pine string literal as it is. */
const PLAIN_PREFIX = /^[A-Za-z0-9_-]+$/u;

function keptSymbol(value: string, chartPrefix: string): string {
  const kept = `str.replace_all(${value}, ":", "${KEPT_COLON}")`;
  if (!chartPrefix) return kept;
  return `str.replace_all(${kept}, "${chartPrefix}${KEPT_COLON}", "${chartPrefix}:")`;
}

/** The arguments with the symbol, the first positional one or `symbol =`, wrapped. */
function rewriteArgs(inner: string, chartPrefix: string): string {
  const args = splitArgs(inner).map(parseArg);
  const symbol = args.findIndex((arg, index) => arg.name === "symbol" || (index === 0 && arg.name === null));
  return args
    .map((arg, index) => {
      if (index !== symbol) return `${arg.prefix}${arg.value}`;
      const value = arg.value.trimEnd();
      return `${arg.prefix}${keptSymbol(value, chartPrefix)}${arg.value.slice(value.length)}`;
    })
    .join(",");
}

function rewriteText(text: string, chartPrefix: string): string {
  let result = "";
  let cursor = 0;
  for (const match of text.matchAll(CALL)) {
    if (match.index < cursor) continue;
    const open = match.index + match[0].length - 1;
    const close = matchingParen(text, open);
    if (close === -1) break;
    const inner = rewriteText(text.slice(open + 1, close), chartPrefix);
    result += `${text.slice(cursor, open + 1)}${rewriteArgs(inner, chartPrefix)})`;
    cursor = close + 1;
  }
  return result + text.slice(cursor);
}

/**
 * The source with every request.security symbol keeping its exchange prefix through PineTS.
 * `chartPrefix` is the chart's `syminfo.prefix`, whose colon stays.
 */
export function keepExchangePrefixes(source: string, chartPrefix = ""): string {
  if (!/request\.security/u.test(source)) return source;
  const masked = mask(source);
  const prefix = PLAIN_PREFIX.test(chartPrefix) ? chartPrefix : "";
  return unmask({ text: rewriteText(masked.text, prefix), parts: masked.parts });
}
