// SPDX-License-Identifier: AGPL-3.0-only
// The trades of a strategy() script, from the broker emulator's state that PineTS keeps.
import type { StrategyResult, StrategyTrade } from "./protocol";

/** One entry of PineTS's `opentrades` or `closedtrades`. */
interface PineTsTrade {
  entry_id?: unknown;
  size?: unknown;
  entry_time?: unknown;
  entry_price?: unknown;
  exit_id?: unknown;
  exit_time?: unknown;
  exit_price?: unknown;
  profit?: unknown;
}

const num = (value: unknown): number => (typeof value === "number" ? value : Number.NaN);

function serializeTrade(trade: PineTsTrade): StrategyTrade {
  const size = num(trade.size);
  const out: StrategyTrade = {
    entryId: String(trade.entry_id ?? ""),
    direction: size < 0 ? "short" : "long",
    quantity: Math.abs(size),
    entryTime: num(trade.entry_time),
    entryPrice: num(trade.entry_price),
  };
  if (typeof trade.exit_time !== "number") return out;
  return {
    ...out,
    exitId: String(trade.exit_id ?? ""),
    exitTime: trade.exit_time,
    exitPrice: num(trade.exit_price),
    profit: num(trade.profit),
  };
}

const trades = (list: unknown): StrategyTrade[] =>
  Array.isArray(list) ? list.map((trade: PineTsTrade) => serializeTrade(trade)) : [];

export function serializeStrategy(state: { opentrades?: unknown; closedtrades?: unknown }): StrategyResult {
  return { closedTrades: trades(state.closedtrades), openTrades: trades(state.opentrades) };
}
