// SPDX-License-Identifier: AGPL-3.0-only
// Features the runner cannot serve. A script that uses one fails with a message naming it, not
// with a transpile error or, worse, a wrong result: PineTS returns the plain symbol from
// ticker.renko() and the other chart-type constructors, so request.security would read
// standard candles without a word.
import { mask } from "./legacy";

const LIBRARY_IMPORT = /^[ \t]*import[ \t]+([\w.-]+\/[\w.-]+\/\d+)/mu;
const CHART_TYPE = /(?<![\w.])ticker\.(renko|kagi|linebreak|pointfigure)[ \t]*\(/u;

/**
 * The "at line:column" suffix the runner's errors carry. Masking keeps lines but not columns, so
 * the line comes from the masked text and the column from the source line.
 */
function position(source: string, text: string, offset: number, token: string): string {
  const line = text.slice(0, offset).split("\n").length;
  const column = (source.split("\n")[line - 1] ?? "").indexOf(token) + 1;
  return `at ${line}:${Math.max(column, 1)}`;
}

/** Throws when the script needs a feature the runner does not have. */
export function refuseUnsupported(source: string): void {
  const { text } = mask(source);
  const library = LIBRARY_IMPORT.exec(text);
  if (library) {
    const where = position(source, text, library.index, "import");
    throw new Error(`Pine libraries are not supported yet (import ${library[1]} ${where})`);
  }
  const chartType = CHART_TYPE.exec(text);
  if (chartType) {
    const token = `ticker.${chartType[1]}`;
    throw new Error(
      `Renko, Kagi, Line Break and Point & Figure candles are not supported yet (${token} ${position(source, text, chartType.index, token)}). ticker.heikinashi works.`,
    );
  }
}
