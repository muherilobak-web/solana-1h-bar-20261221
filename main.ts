// Dip Ledger 72h — deterministic mean-reversion dip buyer for agent-fun/bars-replay/v1.
//
// Idea: in a 72-bar final window there is no time for slow indicators to mature, so every
// indicator here is adaptive: an EMA seeded at the first close, a Wilder RSI that starts
// from whatever changes exist, and volatility from the last up-to-36 hourly log returns.
// A composite dip score (low RSI, price below the EMA in volatility units, 6h/12h drop)
// ranks the universe each bar; only deep dips in the top 4 are bought, sized by score,
// scaled in at most twice more if the dip deepens, and sold on mean reversion
// (take-profit in volatility units, RSI back to neutral, price back at the EMA),
// a volatility stop-loss, a trailing give-back, or a 30-bar time stop. A breadth
// filter halves size when nearly everything is crashing together and refuses to catch
// a bar that is still falling hard. A small bull-breadth core sleeve (top-4 24h
// momentum at ~9% each) only switches on when at least 5 of 7 assets sit above their
// EMA and the market is up >3% over 24h, so a straight bull final is not spent in cash
// while buy-and-hold runs away. No clock, no randomness, no network: decisions use
// closed bars only, so two runs produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const P = {
  meanW: 42, // EMA span for the rolling mean
  rsiRef: 40, // RSI at/above this contributes no dip score
  wRsi: 1.0,
  wZ: 0.7, // weight: distance below EMA, volatility-normalised
  wDip12: 0.7, // weight: 12h drop
  wDip6: 0.4, // weight: 6h drop
  entryThr: 0.59, // minimum composite score to open
  topK: 4, // only the strongest dips each bar
  baseW: 0.13, // base weight, scaled by (0.7 + score)
  maxW: 0.24, // per-asset cap, under the harness 25%
  maxExpo: 0.85, // total exposure cap
  tpSig: 4.4, // take-profit = clamp(tpSig * sigma, 1.2%, 4.5%)
  slSig: 7.6, // stop-loss  = clamp(slSig * sigma, 2.0%, 6.0%)
  maxHold: 30, // bars before a non-rebounding position is cut
  cooldown: 6, // bars after an exit before re-entry in the same asset
  addDrop: 0.015, // scale-in only if price fell this far below average cost
  maxTranche: 3,
  trailArm: 0.02, // trailing stop arms after +2% peak gain
  trailGive: 0.012, // ...and exits on a 1.2% give-back from the peak
  rsiExit: 58,
  breadthScale: 0.55, // size multiplier in a broad crash
  minBars: 8, // history needed before the first entry
  bullW: 0.09, // bull-sleeve target weight per asset
  bullMin: 5, // assets above EMA needed for the bull sleeve
  bullRet: 0.03, // market 24h return needed for the bull sleeve
};

interface Ind {
  rsi: number;
  ema: number;
  sig: number;
  z: number;
  r1: number;
  r6: number;
  r12: number;
  r24: number;
  score: number;
}

interface Track {
  entryBar: number;
  tranches: number;
  peak: number;
  lastExit: number;
  pending: boolean; // opening buy decided, not yet confirmed by a position next bar
  bull: boolean; // position opened by the bull sleeve, not by a dip entry
}

const hist = new Map<string, number[]>();
const track = new Map<string, Track>();

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function indicators(h: number[]): Ind {
  const n = h.length;
  const c = h[n - 1]!;
  const alpha = 2 / (P.meanW + 1);
  let ema = h[0]!;
  for (let i = 1; i < n; i++) ema += alpha * (h[i]! - ema);

  // Wilder RSI(14), seeded from the first available changes so it works early.
  let rsi = 50;
  if (n >= 3) {
    const seed = Math.min(14, n - 1);
    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= seed; i++) {
      const d = h[i]! - h[i - 1]!;
      if (d > 0) gain += d;
      else loss -= d;
    }
    gain /= seed;
    loss /= seed;
    for (let i = seed + 1; i < n; i++) {
      const d = h[i]! - h[i - 1]!;
      gain = (gain * 13 + Math.max(d, 0)) / 14;
      loss = (loss * 13 + Math.max(-d, 0)) / 14;
    }
    rsi = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }

  // Hourly log-return volatility over the last up-to-36 bars, floored.
  let sig = 0.008;
  const from = Math.max(1, n - 36);
  if (n - from >= 4) {
    const rets: number[] = [];
    for (let i = from; i < n; i++) rets.push(Math.log(h[i]! / h[i - 1]!));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const varr = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
    sig = Math.max(0.003, Math.sqrt(varr));
  }

  const ret = (k: number): number => (n > k ? c / h[n - 1 - k]! - 1 : c / h[0]! - 1);
  const dev = (ema - c) / c;
  const z = dev / (sig * Math.sqrt(Math.min(P.meanW, n) / 4));
  const r6 = ret(6);
  const r12 = ret(12);

  let score = 0;
  score += (P.wRsi * Math.max(0, P.rsiRef - rsi)) / P.rsiRef;
  score += (P.wZ * clamp(z, 0, 3)) / 3;
  score += (P.wDip12 * clamp(-r12, 0, 0.12)) / 0.12;
  score += (P.wDip6 * clamp(-r6, 0, 0.08)) / 0.08;

  return { rsi, ema, sig, z, r1: ret(1), r6, r12, r24: ret(24), score };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = state.seq;
  // Record closed bars (warm-up bars included: they are history, not trades).
  for (const b of batch.bars) {
    const info = state.symbols.get(b.symbol);
    if (!info) continue;
    const close = Number(BigInt(b.c)) / 10 ** info.price_scale;
    if (!Number.isFinite(close) || close <= 0) continue;
    const h = hist.get(b.symbol) ?? [];
    h.push(close);
    if (h.length > 400) h.splice(0, h.length - 400);
    hist.set(b.symbol, h);
  }
  if (state.warmingUp) return [];

  const symbols = [...state.symbols.keys()].filter((s) => (hist.get(s)?.length ?? 0) >= 2);
  if (symbols.length === 0) return [];
  const ind = new Map<string, Ind>();
  for (const s of symbols) ind.set(s, indicators(hist.get(s)!));
  const ranked = [...symbols].sort((a, b) => {
    const d = ind.get(b)!.score - ind.get(a)!.score;
    return d !== 0 ? d : a < b ? -1 : 1;
  });
  const rankOf = new Map(ranked.map((s, i) => [s, i]));

  const equity = Number(state.equity) / 1e6;
  let cashLeft = Number(state.cash) / 1e6;
  if (!(equity > 0)) return [];

  // Breadth / regime.
  const crash = symbols.filter((s) => ind.get(s)!.r12 < -0.03).length;
  const mkt6 = symbols.reduce((a, s) => a + ind.get(s)!.r6, 0) / symbols.length;
  const scale = crash >= 6 && mkt6 < -0.025 ? P.breadthScale : 1;

  let expo = 0;
  for (const s of symbols) {
    const pos = state.positions.get(s);
    if (pos && pos.qty > 0n) expo += Number(state.value(s, pos.qty)) / 1e6 / equity;
  }

  const orders: OrderInput[] = [];
  const ordered = new Set<string>();

  const buy = (s: string, usd: number): boolean => {
    const room = Number(state.weightRoom(s)) / 1e6;
    const amt = Math.min(usd, cashLeft * 0.95, room);
    if (amt <= 50 || expo >= P.maxExpo || ordered.has(s)) return false;
    orders.push({
      side: 'buy',
      symbol: s,
      notional_quote_units: BigInt(Math.floor(amt * 1e6)),
      max_slippage_bps: 300,
    });
    ordered.add(s);
    cashLeft -= amt;
    expo += amt / equity;
    return true;
  };

  for (const s of symbols) {
    const h = hist.get(s)!;
    const c = h[h.length - 1]!;
    const i2 = ind.get(s)!;
    const pos = state.positions.get(s);
    let t = track.get(s);
    if (!t) {
      t = { entryBar: -999, tranches: 0, peak: 0, lastExit: -999, pending: false, bull: false };
      track.set(s, t);
    }

    if (pos && pos.qty > 0n) {
      t.pending = false; // opening buy confirmed filled
      const info = state.symbols.get(s)!;
      const qtyUnits = Number(pos.qty) / 10 ** info.qty_scale;
      const avg = qtyUnits > 0 ? Number(pos.cost) / 1e6 / qtyUnits : c;
      if (t.tranches === 0) {
        t.tranches = 1;
        t.entryBar = seq;
        t.peak = c;
      }
      t.peak = Math.max(t.peak, c);
      const gain = avg > 0 ? c / avg - 1 : 0;
      const tp = clamp(P.tpSig * i2.sig, 0.012, 0.045);
      const sl = clamp(P.slSig * i2.sig, 0.02, 0.06);
      const hold = seq - t.entryBar;
      const exit =
        gain >= tp ||
        gain <= -sl ||
        // Bull-sleeve positions skip the mean-reversion exits: high RSI and
        // price above the EMA are the normal bull regime, not a sell signal.
        // TP / trailing / SL / time stop still apply to them.
        (!t.bull && i2.rsi >= P.rsiExit && gain > 0.004) ||
        (!t.bull && c >= i2.ema * 0.999 && gain > 0.003 && hold >= 4) ||
        (avg > 0 && t.peak / avg - 1 >= P.trailArm && c <= t.peak * (1 - P.trailGive)) ||
        (hold >= P.maxHold && gain < 0.002);
      if (exit) {
        orders.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: 500 });
        ordered.add(s);
        t.tranches = 0;
        t.peak = 0;
        t.bull = false;
        t.lastExit = seq;
        continue;
      }
      // Scale in only on a deeper, still top-ranked dip.
      if (
        t.tranches < P.maxTranche &&
        i2.score >= P.entryThr + 0.08 &&
        c < avg * (1 - P.addDrop) &&
        (rankOf.get(s) ?? 99) < P.topK
      ) {
        const cur = Number(state.value(s, pos.qty)) / 1e6 / equity;
        const tgt = Math.min(P.maxW, P.baseW * (0.7 + i2.score) * scale);
        if (buy(s, (tgt - cur) * equity)) {
          t.tranches += 1;
          t.bull = false; // dip scale-in: position is mean-reversion managed now
        }
      }
    } else {
      if (t.tranches > 0) {
        // Position vanished. A pending opening buy that never landed (rejected,
        // e.g. slippage cap in the 1-bar latency) is not an exit: clear it with
        // no cooldown. Only a confirmed position that vanished records an exit.
        const wasPending = t.pending;
        t.tranches = 0;
        t.peak = 0;
        t.pending = false;
        t.bull = false;
        if (!wasPending && seq - t.lastExit > 1) t.lastExit = seq;
      }
      if (h.length < P.minBars) continue;
      if (seq - t.lastExit < P.cooldown) continue;
      if (i2.score < P.entryThr || (rankOf.get(s) ?? 99) >= P.topK) continue;
      if (crash >= 6 && i2.r1 < -0.008) continue; // still falling hard: wait
      const tgt = Math.min(P.maxW, P.baseW * (0.7 + i2.score) * scale);
      if (buy(s, tgt * equity)) {
        t.tranches = 1;
        t.entryBar = seq + 1;
        t.peak = c;
        t.pending = true;
        t.bull = false;
      }
    }
  }

  // Bull-breadth core sleeve: insurance against spending a bull final in cash.
  const above = symbols.filter((s) => hist.get(s)![hist.get(s)!.length - 1]! > ind.get(s)!.ema).length;
  const mkt24 = symbols.reduce((a, s) => a + ind.get(s)!.r24, 0) / symbols.length;
  if (symbols.every((s) => hist.get(s)!.length >= 16) && above >= P.bullMin && mkt24 > P.bullRet) {
    const mom = [...symbols]
      .sort((a, b) => {
        const d = ind.get(b)!.r24 - ind.get(a)!.r24;
        return d !== 0 ? d : a < b ? -1 : 1;
      })
      .slice(0, 4);
    for (const s of mom) {
      const pos = state.positions.get(s);
      const cur = pos && pos.qty > 0n ? Number(state.value(s, pos.qty)) / 1e6 / equity : 0;
      if (cur < P.bullW - 0.02 && buy(s, (P.bullW - cur) * equity)) {
        const t = track.get(s)!;
        if (t.tranches === 0) {
          t.tranches = 1;
          t.entryBar = seq + 1;
          t.peak = hist.get(s)![hist.get(s)!.length - 1]!;
          t.pending = true;
          t.bull = true;
        }
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
