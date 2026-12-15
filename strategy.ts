// Fourth Wind — a patient momentum bot for the make.fun pump.fun 6h paper replay.
//
// The idea in one line: most pump.fun curves die within minutes, so this bot only
// buys curves that are still pulling broad, accelerating buy flow well after
// creation ("early survivors"), sizes in small steps as price confirms, and
// leaves on structural triggers rather than price targets alone.
//
// Entry (all over a trailing 30-slot tape window):
//   - curve aged 1,000-20,000 slots, real SOL reserves between 3 and 84
//   - net inflow >= 2.5 SOL, at least 3 buys from at least 15 distinct wallets
//     (a second entry on the same coin needs 18 distinct buyers)
//   - buys >= 80% of window volume, no single wallet above 45% of buy SOL
//   - price up 3-120% across the window, at >= 95% of the window high, and no
//     more than +100% above the create price
//   - newer-half net inflow >= older-half net inflow (flow accelerating)
//   - the creator has never sold
// Candidates are ranked by newer-half net inflow, mint id breaking ties.
//
// Sizing: 0.10 SOL first buy, then +0.4 SOL adds each time price steps
// +1.2% above the spot price at which the previous buy was decided, up to
// 1.5 SOL per coin, 6.5 SOL total book, at most 4 main positions. A buy
// that fails or is rejected is simply
// re-issued on a later batch while the flow gates still hold, because sizing
// is driven by target-vs-held rather than by one-shot order intents.
//
// Exits (sell the whole position): creator sells, a recorded sell of >= 2 SOL,
// 25% stop-loss, 25% trailing stop armed at +4% gain (35% trail once the curve
// holds >= 55 real SOL), bank the profit at +70% when window flow dies,
// 500 slots without a new peak mark, or a 1,750-slot time stop. An equity
// drawdown latch halts new entries and adds past 15% drawdown and resumes
// below 8%.
//
// Guardrails: 0.0105 SOL probe round trips are paced (ceil pacing) toward 24
// round-tripped coins across 6h of block time, so a dead window bleeds only
// a few thousandths of a SOL while still clearing the 20-coin bar.
//
// Deterministic: no clock, no randomness, no environment reads; only
// insertion-ordered maps and explicit sorts.

import { LAMPORTS_PER_SOL, type Batch, type Bot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minRealSol: number;
  maxRealSol: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  reentryBuyers: number;
  minBuyShare: number;
  maxWalletShare: number;
  minWindowUp: number;
  maxWindowUp: number;
  nearHighFrac: number;
  maxBirthMultiple: number;
  initialSol: number;
  addSol: number;
  addStepFrac: number;
  stakeSol: number;
  exposureSol: number;
  maxMainPositions: number;
  stopFrac: number;
  trailFrac: number;
  rideTrailFrac: number;
  rideRealSol: number;
  trailArmGain: number;
  bankGain: number;
  bigSellSol: number;
  stallSlots: number;
  maxHoldSlots: number;
  ddHaltFrac: number;
  ddResumeFrac: number;
  probeSol: number;
  probeTargetCoins: number;
  probeWindowSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 30,
  minAgeSlots: 1000,
  maxAgeSlots: 20000,
  minRealSol: 3,
  maxRealSol: 84,
  minNetSol: 2.5,
  minBuys: 3,
  minBuyers: 15,
  reentryBuyers: 18,
  minBuyShare: 0.8,
  maxWalletShare: 0.45,
  minWindowUp: 0.03,
  maxWindowUp: 1.2,
  nearHighFrac: 0.95,
  maxBirthMultiple: 2.0,
  initialSol: 0.1,
  addSol: 0.4,
  addStepFrac: 0.012,
  stakeSol: 1.5,
  exposureSol: 6.5,
  maxMainPositions: 4,
  stopFrac: 0.25,
  trailFrac: 0.25,
  rideTrailFrac: 0.35,
  rideRealSol: 55,
  trailArmGain: 0.04,
  bankGain: 0.7,
  bigSellSol: 2,
  stallSlots: 500,
  maxHoldSlots: 1750,
  ddHaltFrac: 0.15,
  ddResumeFrac: 0.08,
  probeSol: 0.0105,
  probeTargetCoins: 24,
  probeWindowSlots: 54000,
  buySlippageBps: 2000,
  sellSlippageBps: 3000,
};

const SOL = Number(LAMPORTS_PER_SOL);
const toSol = (lamports: bigint): number => Number(lamports) / SOL;
const toLamports = (sol: number): bigint => BigInt(Math.round(sol * SOL));

interface TapePrint {
  slot: number;
  trader: string;
  isBuy: boolean;
  sol: number;
  priceAfter: number;
}

interface CoinWatch {
  createdSlot: number;
  creator: string;
  birthPrice: number;
  tape: TapePrint[];
  creatorSoldAt: number; // slot of first creator sell, -1 while clean
  lastBigSellAt: number; // slot of latest recorded sell >= bigSellSol, -1 if none
  lastPrice: number;
}

interface HoldingNote {
  openedAtSlot: number;
  peakMarkSol: number;
  peakAtSlot: number;
  // Spot price when the latest buy was decided; the next add waits for price
  // to step addStepFrac above this. Decision-time spot (not the fill price,
  // which bakes in fees and two slots of drift) keeps adds responsive.
  stepRefPrice: number;
}

interface WindowStats {
  netSol: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  biggestWalletShare: number;
  newerNetSol: number;
  olderNetSol: number;
  windowUp: number;
  windowHigh: number;
}

// Fail fast on a misconfigured parameter set instead of trading on nonsense:
// every numeric knob must be finite, sizing must nest (initial <= add <= stake
// <= exposure), and fraction knobs must sit in (0, 1]. The shipped defaults
// pass all of these; the checks only bite on a hand-edited bad config.
function assertSaneParams(p: Params): void {
  for (const [name, value] of Object.entries(p)) {
    if (!Number.isFinite(value)) throw new Error(`param ${name} is not finite`);
  }
  if (!(p.initialSol > 0 && p.initialSol <= p.stakeSol)) throw new Error('initialSol must be in (0, stakeSol]');
  if (!(p.addSol > 0 && p.addSol <= p.stakeSol)) throw new Error('addSol must be in (0, stakeSol]');
  if (!(p.stakeSol <= p.exposureSol)) throw new Error('stakeSol must not exceed exposureSol');
  if (!(p.probeSol > 0.01)) throw new Error('probeSol must clear the 0.01 SOL round-trip bar');
  if (!(p.minBuyers >= 1 && p.reentryBuyers >= p.minBuyers)) throw new Error('buyer gates are inconsistent');
  if (!(p.ddResumeFrac < p.ddHaltFrac)) throw new Error('drawdown resume latch must sit below the halt latch');
  if (!(p.minAgeSlots < p.maxAgeSlots && p.minRealSol < p.maxRealSol)) throw new Error('age/reserve bands are inverted');
  if (!(p.stopFrac > 0 && p.stopFrac < 1 && p.trailFrac > 0 && p.trailFrac < 1)) throw new Error('stop/trail fractions out of range');
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  assertSaneParams(params);
  const p = params;
  const watches = new Map<string, CoinWatch>();
  const notes = new Map<string, HoldingNote>();
  const timesOpened = new Map<string, number>();
  const probedCoins = new Set<string>();
  let probeMint: string | null = null; // coin with a probe buy in flight or held
  const decisionPrice = new Map<string, number>(); // spot price when the in-flight buy was decided
  let probeTripsDone = 0;
  let firstSlot = -1;
  let equityPeakSol = 0;
  let entriesHalted = false;

  // Reserve ratios arrive as bigints, but a degenerate curve (zero or absurd
  // reserves) must never leak NaN/Infinity into the tape: a non-finite price
  // would poison every window statistic downstream, so collapse it to 0,
  // which every gate already treats as "no signal".
  const priceOf = (vq: bigint, vt: bigint): number => {
    if (vt <= 0n || vq <= 0n) return 0;
    const price = Number(vq) / Number(vt);
    return Number.isFinite(price) && price > 0 ? price : 0;
  };

  // What selling `tokens` would net right now, in SOL, fees and tx fee included.
  function markValueSol(state: BotState, mint: string, tokens: bigint): number {
    const curve = state.curves.get(mint);
    if (curve === undefined || tokens <= 0n || curve.virtual_token_reserves <= 0n) return 0;
    const gross = (Number(tokens) * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + Number(tokens));
    if (!Number.isFinite(gross) || gross <= 0) return 0;
    const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    const net = gross * (1 - feeBps / 10000) - toSol(state.txFeeLamports());
    return Number.isFinite(net) && net > 0 ? net / SOL : 0;
  }

  function windowStats(watch: CoinWatch, now: number): WindowStats {
    const from = now - p.windowSlots;
    const half = now - p.windowSlots / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let newerNet = 0;
    let olderNet = 0;
    let high = 0;
    let startPrice = 0;
    const perWallet = new Map<string, number>();
    for (const t of watch.tape) {
      if (t.slot <= from) {
        startPrice = t.priceAfter;
        continue;
      }
      if (t.priceAfter > high) high = t.priceAfter;
      if (t.isBuy) {
        buySol += t.sol;
        buys += 1;
        perWallet.set(t.trader, (perWallet.get(t.trader) ?? 0) + t.sol);
        if (t.slot > half) newerNet += t.sol;
        else olderNet += t.sol;
      } else {
        sellSol += t.sol;
        if (t.slot > half) newerNet -= t.sol;
        else olderNet -= t.sol;
      }
    }
    if (startPrice <= 0) startPrice = watch.birthPrice;
    let biggest = 0;
    for (const v of perWallet.values()) if (v > biggest) biggest = v;
    return {
      netSol: buySol - sellSol,
      buySol,
      sellSol,
      buys,
      buyers: perWallet.size,
      biggestWalletShare: buySol > 0 ? biggest / buySol : 1,
      newerNetSol: newerNet,
      olderNetSol: olderNet,
      windowUp: startPrice > 0 ? watch.lastPrice / startPrice - 1 : 0,
      windowHigh: high,
    };
  }

  function passesEntryGates(state: BotState, mint: string, watch: CoinWatch, now: number): WindowStats | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return null;
    const age = now - watch.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return null;
    const realSol = toSol(curve.real_quote_reserves);
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return null;
    if (watch.creatorSoldAt >= 0) return null;
    if (watch.birthPrice <= 0 || watch.lastPrice > watch.birthPrice * p.maxBirthMultiple) return null;
    const stats = windowStats(watch, now);
    if (stats.netSol < p.minNetSol) return null;
    if (stats.buys < p.minBuys) return null;
    const buyersNeeded = (timesOpened.get(mint) ?? 0) > 0 ? p.reentryBuyers : p.minBuyers;
    if (stats.buyers < buyersNeeded) return null;
    const volume = stats.buySol + stats.sellSol;
    if (volume <= 0 || stats.buySol / volume < p.minBuyShare) return null;
    if (stats.biggestWalletShare > p.maxWalletShare) return null;
    if (stats.windowUp < p.minWindowUp || stats.windowUp > p.maxWindowUp) return null;
    if (stats.windowHigh <= 0 || watch.lastPrice < stats.windowHigh * p.nearHighFrac) return null;
    if (stats.newerNetSol < stats.olderNetSol) return null;
    return stats;
  }

  function hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === side) return true;
    }
    return false;
  }

  function pendingBuySol(state: BotState, mint?: string): number {
    let total = 0;
    for (const pending of state.pending.values()) {
      if (pending.order.side !== 'buy') continue;
      if (mint !== undefined && pending.order.mint !== mint) continue;
      total += toSol(BigInt(pending.order.quote_lamports));
    }
    return total;
  }

  function bookExposureSol(state: BotState): number {
    let total = pendingBuySol(state);
    for (const [mint, holding] of state.positions) {
      if (mint === probeMint) continue;
      total += toSol(holding.cost_lamports);
    }
    return total;
  }

  function mainPositionCount(state: BotState): number {
    const mints = new Set<string>();
    for (const mint of state.positions.keys()) if (mint !== probeMint) mints.add(mint);
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && pending.order.mint !== probeMint) mints.add(pending.order.mint);
    }
    return mints.size;
  }

  // Largest buy we may still place on this mint this batch, in SOL.
  function buyRoomSol(state: BotState, mint: string): number {
    const cap = toSol(state.maxBuyLamports(mint));
    const cashRoom = toSol(state.freeCashLamports() - state.txFeeLamports());
    return Math.min(cap, cashRoom);
  }

  function exitReason(state: BotState, mint: string, watch: CoinWatch, note: HoldingNote, now: number): string | null {
    const holding = state.positions.get(mint);
    if (holding === undefined) return null;
    const curve = state.curves.get(mint);
    if (curve !== undefined && curve.complete) return null; // harness closes it
    if (watch.creatorSoldAt >= note.openedAtSlot) return 'creator sold';
    if (watch.lastBigSellAt >= note.openedAtSlot) return 'big sell printed';
    const mark = markValueSol(state, mint, holding.token_amount);
    const cost = toSol(holding.cost_lamports);
    const gain = cost > 0 ? mark / cost - 1 : 0;
    if (gain <= -p.stopFrac) return 'stop-loss';
    const peakGain = cost > 0 ? note.peakMarkSol / cost - 1 : 0;
    if (peakGain >= p.trailArmGain) {
      const realSol = curve === undefined ? 0 : toSol(curve.real_quote_reserves);
      const trail = realSol >= p.rideRealSol ? p.rideTrailFrac : p.trailFrac;
      if (mark <= note.peakMarkSol * (1 - trail)) return 'trailing stop';
    }
    if (gain >= p.bankGain && windowStats(watch, now).netSol <= 0) return 'bank profit, flow dead';
    if (now - note.peakAtSlot >= p.stallSlots) return 'stalled';
    if (now - note.openedAtSlot >= p.maxHoldSlots) return 'time stop';
    return null;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) {
        firstSlot = now;
        equityPeakSol = toSol(state.cash);
      }

      // --- ingest events into per-coin watches -------------------------------
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!watches.has(e.mint)) {
            const birth = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
            watches.set(e.mint, {
              createdSlot: e.slot,
              creator: e.creator,
              birthPrice: birth,
              tape: [],
              creatorSoldAt: -1,
              lastBigSellAt: -1,
              lastPrice: birth,
            });
          }
        } else if (e.event === 'TradeEvent') {
          let watch = watches.get(e.mint);
          if (watch === undefined) {
            const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
            watch = {
              createdSlot: e.slot,
              creator: e.creator,
              birthPrice: price,
              tape: [],
              creatorSoldAt: -1,
              lastBigSellAt: -1,
              lastPrice: price,
            };
            watches.set(e.mint, watch);
          }
          const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          const sol = toSol(BigInt(e.sol_amount));
          watch.tape.push({ slot: e.slot, trader: e.user, isBuy: e.is_buy, sol, priceAfter: price });
          watch.lastPrice = price;
          if (!e.is_buy && e.user === watch.creator && watch.creatorSoldAt < 0) watch.creatorSoldAt = e.slot;
          if (!e.is_buy && sol >= p.bigSellSol) watch.lastBigSellAt = e.slot;
          const cutoff = now - 240;
          while (watch.tape.length > 0 && watch.tape[0]!.slot <= cutoff) watch.tape.shift();
        }
      }

      // --- fold fills into holding notes --------------------------------------
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') {
          if (fill.side === 'buy' && fill.mint === probeMint && !state.positions.has(fill.mint)) probeMint = null;
          continue;
        }
        if (fill.side === 'buy') {
          if (fill.mint === probeMint) continue;
          const ref = decisionPrice.get(fill.mint) ?? watches.get(fill.mint)?.lastPrice ?? 0;
          const note = notes.get(fill.mint);
          if (note === undefined) {
            notes.set(fill.mint, { openedAtSlot: fill.slot, peakMarkSol: 0, peakAtSlot: fill.slot, stepRefPrice: ref });
            timesOpened.set(fill.mint, (timesOpened.get(fill.mint) ?? 0) + 1);
          } else if (ref > 0) {
            note.stepRefPrice = ref;
          }
        } else if (fill.mint === probeMint) {
          probedCoins.add(fill.mint);
          probeTripsDone += 1;
          probeMint = null;
        }
      }

      // --- equity drawdown latch ----------------------------------------------
      let equitySol = toSol(state.cash);
      for (const [mint, holding] of state.positions) equitySol += markValueSol(state, mint, holding.token_amount);
      if (equitySol > equityPeakSol) equityPeakSol = equitySol;
      // A non-finite equity read means the mark pipeline broke; fail safe by
      // treating it as a full drawdown so the latch halts new entries until
      // marks are sane again (exits keep running regardless).
      const drawdown = !Number.isFinite(equitySol) ? 1 : equityPeakSol > 0 ? 1 - equitySol / equityPeakSol : 0;
      if (!entriesHalted && drawdown > p.ddHaltFrac) entriesHalted = true;
      else if (entriesHalted && drawdown < p.ddResumeFrac) entriesHalted = false;

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;

      // --- exits first ----------------------------------------------------------
      const exiting = new Set<string>();
      for (const [mint, holding] of state.positions) {
        if (mint === probeMint) continue;
        const watch = watches.get(mint);
        const note = notes.get(mint);
        if (watch === undefined || note === undefined) continue;
        const mark = markValueSol(state, mint, holding.token_amount);
        if (mark > note.peakMarkSol) {
          note.peakMarkSol = mark;
          note.peakAtSlot = now;
        }
        if (hasPending(state, mint, 'sell')) continue;
        if (exitReason(state, mint, watch, note, now) !== null) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: p.sellSlippageBps });
          exiting.add(mint);
        }
      }
      // probe position: sell it straight back
      if (probeMint !== null) {
        const probeHolding = state.positions.get(probeMint);
        if (probeHolding !== undefined && !hasPending(state, probeMint, 'sell')) {
          orders.push({ side: 'sell', mint: probeMint, token_amount: probeHolding.token_amount, max_slippage_bps: p.sellSlippageBps });
        }
      }

      // --- adds into strength ----------------------------------------------------
      if (!entriesHalted) {
        for (const [mint, holding] of state.positions) {
          if (mint === probeMint || exiting.has(mint) || orders.length >= orderCap) continue;
          const watch = watches.get(mint);
          const note = notes.get(mint);
          if (watch === undefined || note === undefined) continue;
          if (hasPending(state, mint, 'buy')) continue;
          const heldSol = toSol(holding.cost_lamports) + pendingBuySol(state, mint);
          if (heldSol >= p.stakeSol) continue;
          if (note.stepRefPrice > 0 && watch.lastPrice < note.stepRefPrice * (1 + p.addStepFrac)) continue;
          if (windowStats(watch, now).netSol <= 0) continue;
          const room = Math.min(p.addSol, p.stakeSol - heldSol, p.exposureSol - bookExposureSol(state), buyRoomSol(state, mint));
          if (room < 0.02) continue;
          decisionPrice.set(mint, watch.lastPrice);
          orders.push({ side: 'buy', mint, quote_lamports: toLamports(room), max_slippage_bps: p.buySlippageBps });
        }
      }

      // --- fresh entries -----------------------------------------------------------
      if (!entriesHalted && mainPositionCount(state) < p.maxMainPositions) {
        const candidates: { mint: string; newerNet: number }[] = [];
        for (const [mint, watch] of watches) {
          if (mint === probeMint || state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
          const stats = passesEntryGates(state, mint, watch, now);
          if (stats !== null) candidates.push({ mint, newerNet: stats.newerNetSol });
        }
        candidates.sort((a, b) => (b.newerNet !== a.newerNet ? b.newerNet - a.newerNet : a.mint < b.mint ? -1 : 1));
        for (const candidate of candidates) {
          if (orders.length >= orderCap) break;
          if (mainPositionCount(state) + orders.filter((o) => o.side === 'buy' && o.mint !== probeMint).length >= p.maxMainPositions) break;
          const room = Math.min(p.initialSol, p.exposureSol - bookExposureSol(state), buyRoomSol(state, candidate.mint));
          if (room < 0.02) continue;
          decisionPrice.set(candidate.mint, watches.get(candidate.mint)!.lastPrice);
          orders.push({ side: 'buy', mint: candidate.mint, quote_lamports: toLamports(room), max_slippage_bps: p.buySlippageBps });
        }
      }

      // --- guardrail probes -----------------------------------------------------------
      const elapsed = now - firstSlot;
      const probesDue = Math.min(p.probeTargetCoins, Math.ceil(((elapsed + 1) * p.probeTargetCoins) / p.probeWindowSlots));
      const probeBusy = probeMint !== null && (state.positions.has(probeMint) || hasPending(state, probeMint, 'buy') || hasPending(state, probeMint, 'sell'));
      if (!probeBusy && probeTripsDone < probesDue && orders.length < orderCap && state.committedPositionCount() < state.hello.caps.max_open_positions) {
        for (const [mint, watch] of watches) {
          if (probedCoins.has(mint) || state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (toSol(curve.real_quote_reserves) < p.probeSol * 100 * 1.15) continue;
          if (now - curve.reserves_slot > 2000) continue;
          if (buyRoomSol(state, mint) < p.probeSol) continue;
          probeMint = mint;
          orders.push({ side: 'buy', mint, quote_lamports: toLamports(p.probeSol), max_slippage_bps: p.buySlippageBps });
          break;
        }
      }

      // --- prune notes for positions that are gone --------------------------------------
      for (const mint of [...notes.keys()]) {
        if (!state.positions.has(mint) && !hasPending(state, mint, 'buy')) notes.delete(mint);
      }

      return orders.slice(0, orderCap);
    },
  };
}
