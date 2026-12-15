// Momentum paper-trading bot for the pumpfun-replay harness (agent-fun/replay/v2).
//
// Protocol in one paragraph: the harness sends a hello line, then one batch per slot that
// carries events; each batch lists that slot's chain events, marks for held coins, the fills
// of earlier orders, and the account. The bot answers every batch with orders (buys sized in
// lamports, sells sized in tokens); orders decided on slot s fill at slot s + latency_slots.
// Everything is deterministic: no clock, no environment, no randomness.
//
// Strategy: most new pump.fun coins die within minutes, and round-trip curve fees are about
// 2.5%, so the bot only buys coins that already show real two-sided interest with buyers
// clearly in control, sizes small (0.03 SOL at most, never above the per-order reserve cap),
// and leaves quickly: take profit, stop loss, momentum fade, or a hard time stop. Exits are
// what turn buys into the round trips the guardrails ask for (at least 20 coins), so every
// position has a planned exit from the moment it opens. At most 5 positions at once and each
// coin is traded at most once, which keeps drawdown bounded on 10 SOL of paper capital.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const STAKE_LAMPORTS = 30_000_000n; // 0.03 SOL per position at most
const MIN_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL: above the 0.01 SOL round-trip floor
const MIN_REAL_RESERVE = 5; // SOL of real reserve before a coin is buyable at our size
const MAX_REAL_RESERVE = 40; // SOL: past this the easy early move is usually gone
const MIN_TRADES = 25;
const MIN_BUYERS = 15;
const BUY_SELL_RATIO = 2.5; // recent buy volume must dominate recent sell volume
const MIN_PRICE_GAIN = 1.3; // price vs first trade we saw: proof of demand
const MAX_PRICE_GAIN = 2.5; // already vertical: do not chase
const MAX_AGE_SLOTS = 6_000; // only young coins (about 40 minutes of slots)
const TAKE_PROFIT = 1.25; // estimated value / cost
const STOP_LOSS = 0.88;
const MAX_HOLD_SLOTS = 1_500; // hard time stop, about 20 minutes of slots
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1_500;

interface Coin {
  firstPrice: number;
  lastPrice: number;
  trades: number;
  buyers: Set<string>;
  // Rolling window of the last trades: [slot, signed SOL volume] (buy positive).
  window: Array<[number, number]>;
  createdSlot: number | null;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const traded = new Set<string>(); // one trade per coin, ever
const pendingSell = new Set<string>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // Fold this batch's trades into per-coin statistics.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            firstPrice: 0,
            lastPrice: 0,
            trades: 0,
            buyers: new Set(),
            window: [],
            createdSlot: e.slot,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = { firstPrice: 0, lastPrice: 0, trades: 0, buyers: new Set(), window: [], createdSlot: null };
        coins.set(e.mint, coin);
      }
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (coin.firstPrice === 0 && price > 0) coin.firstPrice = price;
      if (price > 0) coin.lastPrice = price;
      coin.trades += 1;
      const volumeSol = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) coin.buyers.add(e.user);
      coin.window.push([e.slot, e.is_buy ? volumeSol : -volumeSol]);
      if (coin.window.length > 40) coin.window.splice(0, coin.window.length - 40);
    }

    // Fills tell us which buys actually opened and which sells closed.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'sell') pendingSell.delete(f.mint);
        continue;
      }
      if (f.side === 'buy' && !held.has(f.mint)) {
        held.set(f.mint, { entrySlot: f.slot, peakRatio: 1 });
      }
      if (f.side === 'sell') {
        pendingSell.delete(f.mint);
        if (!state.positions.has(f.mint)) held.delete(f.mint);
      }
    }

    // ---- exits first: freeing a slot matters more than opening a new position ----
    for (const [mint, position] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const meta = held.get(mint) ?? { entrySlot: slot, peakRatio: 1 };
      held.set(mint, meta);
      let ratio = 1;
      if (curve && position.cost_lamports > 0n) {
        const spot = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const value = spot * Number(position.token_amount) * 0.987; // less curve fees
        ratio = value / Number(position.cost_lamports);
      }
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const coin = coins.get(mint);
      let recentBuy = 0;
      let recentSell = 0;
      if (coin) {
        for (const [s, v] of coin.window) {
          if (slot - s > 600) continue;
          if (v > 0) recentBuy += v;
          else recentSell -= v;
        }
      }
      const faded = recentSell > 0.3 && recentSell > recentBuy * 1.5;
      const trailed = meta.peakRatio >= 1.25 && ratio < meta.peakRatio * 0.88;
      const expired = slot - meta.entrySlot >= MAX_HOLD_SLOTS;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || faded || trailed || expired) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSell.add(mint);
      }
    }

    // ---- entries ----
    const { caps } = state.hello;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    if (slotsFree > 0) {
      // Rank candidates by recent net buy volume so the strongest flow wins a scarce slot.
      const ranked: Array<{ mint: string; score: number }> = [];
      for (const [mint, coin] of coins) {
        if (traded.has(mint) || state.positions.has(mint)) continue;
        if (coin.trades < MIN_TRADES || coin.buyers.size < MIN_BUYERS) continue;
        if (coin.firstPrice <= 0 || coin.lastPrice <= 0) continue;
        const gain = coin.lastPrice / coin.firstPrice;
        if (gain < MIN_PRICE_GAIN || gain > MAX_PRICE_GAIN) continue;
        if (coin.createdSlot !== null && slot - coin.createdSlot > MAX_AGE_SLOTS) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (slot - curve.reserves_slot > 300) continue; // stale: no recent trade
        const realReserve = Number(curve.real_quote_reserves) / SOL;
        if (realReserve < MIN_REAL_RESERVE || realReserve > MAX_REAL_RESERVE) continue;
        let buyVol = 0;
        let sellVol = 0;
        for (const [s, v] of coin.window) {
          if (slot - s > 900) continue;
          if (v > 0) buyVol += v;
          else sellVol -= v;
        }
        if (buyVol < 3.0 || buyVol < sellVol * BUY_SELL_RATIO) continue;
        ranked.push({ mint, score: buyVol - sellVol });
      }
      ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      for (const { mint } of ranked) {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (amount < MIN_BUY_LAMPORTS) continue;
        if (freeCash < amount + txFee) break;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        traded.add(mint);
        freeCash -= amount + txFee;
        slotsFree -= 1;
      }
    }

    return orders.slice(0, caps.max_orders_per_batch);
  },
});
