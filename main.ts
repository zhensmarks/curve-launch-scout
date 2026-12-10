// Launch scout for the pump.fun replay arena (agent-fun/replay/v2).
//
// The tape of this market is ugly for chasing: a curve that has already run is usually about to
// give it back, and holding a coin to the end loses on most of them. What pays is being early on
// a curve while buyers are still arriving, and letting a trailing stop take the ones that run.
//
// So the bot scouts launches. A mint is a candidate on its first few trades: the real SOL reserve
// is still small, the tape has net inflow, the price sits at or above where the tape opened, and
// the curve is young. Size is deliberately small at that point, because the protocol caps one
// reply's buys on a mint at a share of its real reserve; the position is then added to only while
// the curve keeps growing, so a dead launch costs dust and a runner gets real size.
//
// Every position leaves on the first of: a hard stop against the entry price, a trailing stop
// once the peak is well above entry, a tape that flips to heavy selling, or a time limit. A
// completed curve is closed by the replay itself.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = (whole: number): bigint => BigInt(Math.round(whole * 1e9));

interface TapeEntry {
  readonly slot: number;
  readonly buy: boolean;
  readonly sol: bigint;
  readonly price: bigint;
  readonly user: string;
}

interface Track {
  readonly mint: Pubkey;
  createdSlot: number | null;
  tape: TapeEntry[];
  trades: number;
  complete: boolean;
  entryPrice: bigint;
  entrySlot: number;
  peakPrice: bigint;
  spentLamports: bigint;
  adds: number;
  lastExitSlot: number;
  roundTripped: boolean;
}

interface Params {
  tapeLen: number;
  maxAgeSlots: number;
  minTrades: number;
  maxTrades: number;
  minRealQuoteSol: number;
  maxRealQuoteSol: number;
  minNetInSol: number;
  minPriceHold: number;
  scoutSol: number;
  minScoutSol: number;
  addSol: number;
  maxAdds: number;
  addStep: number;
  addMaxRealQuoteSol: number;
  stopLoss: number;
  trailArm: number;
  trailGive: number;
  takeProfit: number;
  dumpSol: number;
  maxHoldSlots: number;
  cooldownSlots: number;
  maxPositions: number;
  maxExposureSol: number;
}

const PARAMS: Params = {
  tapeLen: 20,
  maxAgeSlots: 90,
  minTrades: 1,
  maxTrades: 12,
  minRealQuoteSol: 0.35,
  maxRealQuoteSol: 9,
  minNetInSol: 0.12,
  minPriceHold: 1,
  scoutSol: 0.045,
  minScoutSol: 0.012,
  addSol: 0.09,
  maxAdds: 2,
  addStep: 0.4,
  addMaxRealQuoteSol: 28,
  stopLoss: 0.45,
  trailArm: 1.15,
  trailGive: 0.55,
  takeProfit: 8,
  dumpSol: 5,
  maxHoldSlots: 8000,
  cooldownSlots: 300,
  maxPositions: 5,
  maxExposureSol: 1.4,
};

const tracks = new Map<Pubkey, Track>();
const roundTripped = new Set<Pubkey>();

function trackFor(mint: Pubkey): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      mint,
      createdSlot: null,
      tape: [],
      trades: 0,
      complete: false,
      entryPrice: 0n,
      entrySlot: -1,
      peakPrice: 0n,
      spentLamports: 0n,
      adds: 0,
      lastExitSlot: -1_000_000,
      roundTripped: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(vQuote: bigint, vToken: bigint): bigint {
  if (vToken <= 0n || vQuote <= 0n) return 0n;
  return (vQuote * 1_000_000_000n) / vToken;
}

function recordEvents(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const t = trackFor(event.mint);
      if (t.createdSlot === null) t.createdSlot = event.slot;
      continue;
    }
    if (event.event === 'CompleteEvent') {
      trackFor(event.mint).complete = true;
      continue;
    }
    const t = trackFor(event.mint);
    if (t.createdSlot === null) t.createdSlot = event.slot;
    t.trades += 1;
    const quote = event.quote_amount ?? event.sol_amount;
    t.tape.push({
      slot: event.slot,
      buy: event.is_buy,
      sol: BigInt(quote),
      price: priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
      user: event.user,
    });
    if (t.tape.length > PARAMS.tapeLen) t.tape.shift();
  }
}

interface TapeStats {
  netIn: bigint;
  buyers: number;
  high: bigint;
  last: bigint;
  first: bigint;
  bigSell: bigint;
  fresh: boolean;
}

function tapeStats(t: Track, nowSlot: number): TapeStats {
  const tape = t.tape;
  let netIn = 0n;
  let high = 0n;
  let bigSell = 0n;
  const buyers = new Set<string>();
  let first = 0n;
  let last = 0n;
  for (let i = 0; i < tape.length; i++) {
    const e = tape[i]!;
    netIn += e.buy ? e.sol : -e.sol;
    if (e.buy) buyers.add(e.user);
    else if (e.sol > bigSell) bigSell = e.sol;
    if (e.price > high) high = e.price;
    if (i === 0) first = e.price;
    last = e.price;
  }
  const fresh = tape.length > 0 && nowSlot - tape[tape.length - 1]!.slot <= 60;
  return { netIn, buyers: buyers.size, high, last, first, bigSell, fresh };
}

function pendingBuysFor(state: BotState, mint: Pubkey): number {
  let n = 0;
  for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) n += 1;
  return n;
}

function pendingSellsFor(state: BotState, mint: Pubkey): number {
  let n = 0;
  for (const p of state.pending.values()) if (p.order.side === 'sell' && p.order.mint === mint) n += 1;
  return n;
}

function exposureLamports(state: BotState): bigint {
  let total = 0n;
  for (const p of state.positions.values()) total += p.cost_lamports;
  return total;
}

function readFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const t = trackFor(fill.mint);
    if (fill.client_id.startsWith('_')) {
      t.entrySlot = -1;
      t.peakPrice = 0n;
      t.spentLamports = 0n;
      continue;
    }
    if (fill.status !== 'filled') {
      if (fill.side === 'buy' && t.spentLamports === 0n) t.entrySlot = -1;
      continue;
    }
    if (fill.side === 'buy') {
      const cost = BigInt(fill.quote_lamports);
      const tokens = BigInt(fill.token_amount);
      const fillPrice = tokens > 0n ? priceOf(cost, tokens) : 0n;
      if (t.spentLamports === 0n || t.entrySlot < 0) {
        t.entryPrice = fillPrice;
        t.peakPrice = fillPrice;
        t.entrySlot = fill.slot;
      }
      t.spentLamports += cost;
      if (fillPrice > t.peakPrice) t.peakPrice = fillPrice;
    } else {
      if (!t.roundTripped && t.spentLamports >= SOL(0.01)) {
        t.roundTripped = true;
        roundTripped.add(fill.mint);
      }
      t.entrySlot = -1;
      t.peakPrice = 0n;
      t.spentLamports = 0n;
      t.adds = 0;
      t.lastExitSlot = fill.slot;
    }
  }
}

function planOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  const now = state.slot;
  const cap = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();

  for (const [mint, holding] of state.positions) {
    if (holding.token_amount <= 0n || pendingSellsFor(state, mint) > 0) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const t = trackFor(mint);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price > t.peakPrice) t.peakPrice = price;
    const entry = t.entryPrice;
    if (entry <= 0n) continue;
    const stats = tapeStats(t, now);
    const held = t.entrySlot >= 0 ? now - t.entrySlot : PARAMS.maxHoldSlots;
    const ratio = Number(price) / Number(entry);
    let exit = ratio <= PARAMS.stopLoss || ratio >= PARAMS.takeProfit;
    if (!exit && t.peakPrice >= Number(entry) * PARAMS.trailArm && Number(price) / Number(t.peakPrice) <= PARAMS.trailGive) exit = true;
    if (!exit && stats.bigSell >= SOL(PARAMS.dumpSol)) exit = true;
    if (!exit && held >= PARAMS.maxHoldSlots) exit = true;
    if (exit) {
      console.error(`exit ${mint} slot=${now} ratio=${ratio.toFixed(3)} held=${held} entry=${entry} peak=${t.peakPrice}`);
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
    }
  }

  if (orders.length >= cap) return orders;

  const free = state.freeCashLamports();
  const committed = state.committedPositionCount();
  let exposure = exposureLamports(state);

  for (const mint of [...state.positions.keys()]) {
    if (orders.length >= cap) break;
    const t = trackFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || t.entrySlot < 0) continue;
    if (t.adds >= PARAMS.maxAdds || pendingBuysFor(state, mint) > 0) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol > PARAMS.addMaxRealQuoteSol) continue;
    if (Number(price) / Number(t.entryPrice) < 1 + PARAMS.addStep * (t.adds + 1)) continue;
    let size = SOL(PARAMS.addSol);
    const sizeCap = state.maxBuyLamports(mint);
    if (sizeCap <= 0n || size > sizeCap) size = sizeCap;
    if (size < SOL(PARAMS.minScoutSol)) continue;
    if (exposure + size > SOL(PARAMS.maxExposureSol)) continue;
    if (free < size + txFee) continue;
    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 1_500 });
    t.adds += 1;
    exposure += size;
  }

  for (const [mint, curve] of state.curves) {
    if (orders.length >= cap) break;
    if (committed >= PARAMS.maxPositions) break;
    if (curve.complete) continue;
    if (state.positions.has(mint) || pendingBuysFor(state, mint) > 0) continue;
    const t = trackFor(mint);
    if (t.complete || t.roundTripped) continue;
    if (t.trades < PARAMS.minTrades || t.trades > PARAMS.maxTrades) continue;
    if (now - t.lastExitSlot < PARAMS.cooldownSlots) continue;
    const age = t.createdSlot === null ? PARAMS.maxAgeSlots + 1 : now - t.createdSlot;
    if (age > PARAMS.maxAgeSlots) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < PARAMS.minRealQuoteSol || realSol > PARAMS.maxRealQuoteSol) continue;
    const stats = tapeStats(t, now);
    if (!stats.fresh) continue;
    if (Number(stats.netIn) / 1e9 < PARAMS.minNetInSol) continue;
    if (stats.first <= 0n || Number(stats.last) / Number(stats.first) < PARAMS.minPriceHold) continue;
    let size = SOL(PARAMS.scoutSol);
    const sizeCap = state.maxBuyLamports(mint);
    if (sizeCap <= 0n) continue;
    if (size > sizeCap) size = sizeCap;
    if (size < SOL(PARAMS.minScoutSol)) continue;
    if (exposure + size > SOL(PARAMS.maxExposureSol)) break;
    if (free < size + txFee) break;
    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 2_000 });
    t.adds = 0;
    exposure += size;
  }

  return orders;
}

await runBot({
  onHello() {
    tracks.clear();
    roundTripped.clear();
  },
  onBatch(state, batch) {
    recordEvents(batch);
    readFills(batch);
    return planOrders(state);
  },
  onDone(state) {
    console.error(`done: cash ${state.cash} open ${state.positions.size} round-trips ${roundTripped.size}`);
  },
});
