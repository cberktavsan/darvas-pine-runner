// SPDX-License-Identifier: AGPL-3.0-only
// TradingView's request.financial, request.earnings, request.economic, request.dividends and
// request.splits. PineTS has no data source for them and answers na. This module rewrites each
// call, before PineTS runs, into request.security on a reserved symbol, which the provider asks
// of the embedder like any other series:
//
//   DARVAS_FINANCIAL|<symbol>|<financial_id>|<period>    DARVAS_ECONOMIC|<country>|<field>
//   DARVAS_EARNINGS|<symbol>|earnings_actual             DARVAS_DIVIDENDS|<symbol>|dividends_gross
//   DARVAS_SPLITS|<symbol>|splits_numerator or splits_denominator
//
// The embedder answers one bar a day: open, high, low and close are the value public by that
// day's end, and volume is 1 on a day the value changed, so `gaps = barmerge.gaps_on` can show a
// value on that bar only.
import { mask, matchingParen, parseArg, splitArgs, unmask, type Arg, type Masked } from "./legacy";

interface Signature {
  readonly kind: "FINANCIAL" | "EARNINGS" | "ECONOMIC" | "DIVIDENDS" | "SPLITS";
  readonly params: readonly string[];
  /** A field the embedder reads, by its Pine constant; other constants stay PineTS's na. */
  readonly fields?: Readonly<Record<string, string>>;
  readonly defaultField?: string;
}

const SIGNATURES: Readonly<Record<string, Signature>> = {
  financial: {
    kind: "FINANCIAL",
    params: ["symbol", "financial_id", "period", "gaps", "ignore_invalid_symbol", "currency"],
  },
  earnings: {
    kind: "EARNINGS",
    params: ["ticker", "field", "gaps", "lookahead", "ignore_invalid_symbol", "currency"],
    fields: { "earnings.actual": "earnings_actual" },
    defaultField: "earnings.actual",
  },
  economic: {
    kind: "ECONOMIC",
    params: ["country_code", "field", "gaps", "ignore_invalid_symbol"],
  },
  dividends: {
    kind: "DIVIDENDS",
    params: ["ticker", "field", "gaps", "lookahead", "ignore_invalid_symbol", "currency"],
    fields: { "dividends.gross": "dividends_gross" },
    defaultField: "dividends.gross",
  },
  splits: {
    kind: "SPLITS",
    params: ["ticker", "field", "gaps", "lookahead", "ignore_invalid_symbol"],
    fields: { "splits.numerator": "splits_numerator", "splits.denominator": "splits_denominator" },
  },
};

const RESERVED = /^DARVAS_(FINANCIAL|EARNINGS|ECONOMIC|DIVIDENDS|SPLITS)\|/u;
/** Arguments after the symbol, by kind; the symbol is the rest, so it may hold `|` itself. */
const FIELD_COUNT: Readonly<Record<string, number>> = { FINANCIAL: 2 };
/**
 * PineTS keeps only the text between a ticker's first and second `:`, so the symbol travels with
 * `~` in their place and the provider puts them back.
 */
const COLON = "~";
/** The script's `ignore_invalid_symbol`: a series the embedder cannot serve is na. */
const IGNORE = "|na";
const CALL = /(?<![\w.])request\.(financial|earnings|economic|dividends|splits)[ \t]*\(/gu;

/** Arguments by parameter name: positional ones in order, then the named ones. */
function bind(args: readonly Arg[], params: readonly string[]): Map<string, string> | null {
  const bound = new Map<string, string>();
  for (const [index, arg] of args.entries()) {
    const name = arg.name ?? params[index];
    if (name === undefined || !params.includes(name) || bound.has(name)) return null;
    bound.set(name, arg.value.trim());
  }
  return bound;
}

const literal = (value: string | undefined, masked: Masked): string | undefined =>
  value === undefined ? undefined : unmask({ text: value, parts: masked.parts }).trim();

const isString = (value: string, text: string): boolean =>
  value === `"${text}"` || value === `'${text}'`;

/** The reserved symbol as a Pine string expression, or null when PineTS's na should stay. */
function reservedSymbol(signature: Signature, bound: Map<string, string>, masked: Masked) {
  const subject = bound.get(signature.params[0]!);
  if (subject === undefined) return null;
  const parts = [`"DARVAS_${signature.kind}|"`];
  parts.push(signature.kind === "ECONOMIC" ? `(${subject})` : `str.replace_all(${subject}, ":", "${COLON}")`);
  if (signature.kind === "FINANCIAL") {
    const id = bound.get("financial_id");
    const period = bound.get("period");
    if (id === undefined || period === undefined || isString(literal(period, masked) ?? "", "FH")) return null;
    parts.push(`"|"`, `(${id})`, `"|"`, `(${period})`);
  } else if (signature.fields) {
    const field = literal(bound.get("field"), masked) ?? signature.defaultField;
    const code = field === undefined ? undefined : signature.fields[field];
    if (code === undefined) return null;
    parts.push(`"|${code}"`);
  } else {
    const field = bound.get("field");
    if (field === undefined) return null;
    parts.push(`"|"`, `(${field})`);
  }
  const ignore = signature.kind === "ECONOMIC" ? "true" : (bound.get("ignore_invalid_symbol") ?? "false");
  if (ignore === "true") parts.push(`"${IGNORE}"`);
  else if (ignore !== "false") parts.push(`((${ignore}) ? "${IGNORE}" : "")`);
  return parts.join(" + ");
}

function rewriteCall(name: string, inner: string, masked: Masked): string | null {
  const signature = SIGNATURES[name]!;
  const bound = bind(splitArgs(inner).map(parseArg), signature.params);
  if (!bound) return null;
  const symbol = reservedSymbol(signature, bound, masked);
  if (symbol === null) return null;
  const gapsOn = literal(bound.get("gaps"), masked) === "barmerge.gaps_on";
  const lookahead = bound.get("lookahead");
  return [
    `request.security(${symbol}, "D", ${gapsOn ? "volume > 0 ? close : na" : "close"}`,
    gapsOn ? ", gaps = barmerge.gaps_on" : "",
    lookahead === undefined ? "" : `, lookahead = ${lookahead}`,
    ")",
  ].join("");
}

function rewriteText(text: string, masked: Masked): string {
  let result = "";
  let cursor = 0;
  for (const match of text.matchAll(CALL)) {
    if (match.index < cursor) continue;
    const open = match.index + match[0].length - 1;
    const close = matchingParen(text, open);
    if (close === -1) break;
    const inner = rewriteText(text.slice(open + 1, close), masked);
    result += text.slice(cursor, match.index);
    result += rewriteCall(match[1]!, inner, masked) ?? `${match[0]}${inner})`;
    cursor = close + 1;
  }
  return result + text.slice(cursor);
}

/** The source with each fundamentals call Darvas can serve read through request.security. */
export function rewriteFundamentals(source: string): string {
  if (!/request\.(financial|earnings|economic|dividends|splits)\b/u.test(source)) return source;
  const masked = mask(source);
  return unmask({ text: rewriteText(masked.text, masked), parts: masked.parts });
}

export interface FundamentalsSeries {
  /** The symbol the embedder reads, its own symbol in place of the chart's. */
  readonly symbol: string;
  /** The script passed `ignore_invalid_symbol = true`: na instead of a failed run. */
  readonly ignore: boolean;
}

/**
 * A reserved symbol as the embedder reads it, or null for any other ticker. `onChart` turns the
 * chart's ticker, as `syminfo.tickerid` names it, into the chart symbol the embedder sent.
 */
export function fundamentalsSeries(tickerId: string, onChart: (symbol: string) => string): FundamentalsSeries | null {
  const kind = RESERVED.exec(tickerId)?.[1];
  if (kind === undefined) return null;
  const ignore = tickerId.endsWith(IGNORE);
  const parts = (ignore ? tickerId.slice(0, -IGNORE.length) : tickerId).split("|");
  const fields = parts.splice(parts.length - (FIELD_COUNT[kind] ?? 1));
  const subject = parts.slice(1).join("|").replaceAll(COLON, ":");
  const symbol = kind === "ECONOMIC" ? subject : onChart(subject);
  return { symbol: [parts[0], symbol, ...fields].join("|"), ignore };
}
