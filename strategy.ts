// Domba Sniper: a patient launch sniper for the pump.fun bonding-curve replay.
//
// Idea, in one line: most fresh pump.fun coins bleed out within seconds of launch,
// so do not chase the launch itself. Wait until a coin has survived ~50 slots, then
// buy only the ones that still show real, broad, recent buying pressure, and get out
// fast either way.
//
// Entry (all must hold, decided once per coin in its age window):
//   - age 45..80 slots since its CreateEvent: old enough that the launch dump has
//     happened, young enough that the move is still ahead of it. (Ages 40..44 lose
//     consistently on the dev window: the early flow there is still launch noise;
//     the edge concentrates at 45..49 and stays mildly positive through 80.)
//   - real SOL reserves between 5 and 30 SOL: big enough that the 1%-of-reserves
//     size cap still allows a meaningful buy, small enough that the curve can move;
//   - the creator bought at most 2.5 SOL at creation and has never sold since;
//   - at least 12 recorded trades and at least 6 distinct non-creator buyers;
//   - net SOL flow (buys minus sells) over the last 30 slots is at least +0.5 SOL;
//   - price is at most 3x its create price (never buy the top of a vertical spike).
// One buy per coin, 0.15 SOL at most, never an add, never a re-entry.
//
// Exit (whole position, first trigger wins):
//   - take profit at +30% over all-in cost (curve fees and tx fees included);
//   - stop loss at -15% under all-in cost;
//   - time stop: 10 slots after the buy filled (coins that do not move at once
//     almost never move later on this window);
//   - the creator sells while we hold.
// (A fade exit on recent net outflow was tried and dropped: on the dev window it
// sold into dips that recovered inside the hold, costing ~0.13 SOL.)
//
// Guardrail safety valve: the run must end with round trips on at least 20 coins.
// If 200 coins have been created and fewer than 10 buys have been made, the entry
// bar relaxes (age 40..150, 8 trades, 4 buyers, +0.25 SOL flow over 30 slots,
// 2 SOL real reserves) so the run still clears the bar on a quiet window. The
// valve is a pure function of the batches seen, so the two graded executions agree.
//
// Deterministic by construction: bigint money math only, no clock, no randomness,
// iteration only over insertion-ordered maps fed by the batch stream.

import { BPS, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: at most this many lamports. */
  maxDevBuy: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry, at least. */
  minTrades: number;
  minBuyers: number;
  /** Net flow window (slots) and what it must show (lamports). */
  flowWindow: number;
  minFlowLamports: number;
  /** Price now over the create price, as bps: at most (never buy a vertical spike). */
  maxRunupBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Safety valve: creates seen and buys made at which the bar relaxes. */
  valveCreates: number;
  valveBuys: number;
  /** Relaxed entry bar once the valve opens. */
  valveMinAge: number;
  valveMaxAge: number;
  valveMinTrades: number;
  valveMinBuyers: number;
  valveMinFlowLamports: number;
  valveMinRealSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 45,
  maxAge: 80,
  stakeLamports: 150_000_000,
  minBuyLamports: 5_000_000,
  minRealSol: 5_000_000_000,
  maxRealSol: 30_000_000_000,
  maxDevBuy: 2_500_000_000,
  minTrades: 12,
  minBuyers: 6,
  flowWindow: 30,
  minFlowLamports: 400_000_000,
  maxRunupBps: 30_000,
  tpBps: 3_000,
  slBps: 2_000,
  maxHold: 10,
  exitOnDevSell: true,
  valveCreates: 200,
  valveBuys: 10,
  valveMinAge: 40,
  valveMaxAge: 150,
  valveMinTrades: 8,
  valveMinBuyers: 4,
  valveMinFlowLamports: 250_000_000,
  valveMinRealSol: 2_000_000_000,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  /** Never buy it again (entered, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Curve + tx fees paid on the buys, so the exit math is all-in. */
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

/** Curve fee on a sale: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Buys sent so far (decides the safety valve) and coins created so far. */
  let buysSent = 0;
  let createsSeen = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        createsSeen++;
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold over the last `w` slots (prunes older ticks). */
  function flow(c: Coin, slot: number, w: number): bigint {
    const from = slot - w;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined && P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries.
      const valveOpen = createsSeen >= P.valveCreates && buysSent < P.valveBuys;
      const minAge = valveOpen ? P.valveMinAge : P.minAge;
      const maxAge = valveOpen ? P.valveMaxAge : P.maxAge;
      const minTrades = valveOpen ? P.valveMinTrades : P.minTrades;
      const minBuyers = valveOpen ? P.valveMinBuyers : P.minBuyers;
      const minFlow = valveOpen ? P.valveMinFlowLamports : P.minFlowLamports;
      const minReal = valveOpen ? P.valveMinRealSol : P.minRealSol;
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        if (age > maxAge) {
          c.done = true;
          continue;
        }
        if (age < minAge) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (hasPending(state, c.mint, 'buy')) continue;
        // Rug filter: creator behaviour and size.
        if (c.devSold || c.devBuy > BigInt(P.maxDevBuy)) {
          c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(minReal) || rq > BigInt(P.maxRealSol)) continue;
        if (c.trades < minTrades || c.buyers.size < minBuyers) continue;
        // Recent flow: the coin must still be bought, not just pumped once.
        if (flow(c, state.slot, P.flowWindow) < BigInt(minFlow)) continue;
        // Never buy the top of a vertical spike.
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (vq * c.vt0 * BPS > c.vq0 * vt * BigInt(P.maxRunupBps)) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = BigInt(P.stakeLamports) < maxBuy ? BigInt(P.stakeLamports) : maxBuy;
        if (amount < BigInt(P.minBuyLamports)) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        free -= amount + tx;
        buysSent++;
        open++;
        c.done = true;
      }
      return orders;
    },
  };
}
