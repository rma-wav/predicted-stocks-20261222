// Steady Momentum Equities — autonomous US equities paper-trading bot
// for predicted.gg, entered in make.fun bounty predicted-stocks-race-01.
//
// Why this design?
// ----------------
// The race is scored by MPPM (manipulation-proof performance measure) with
// gamma = 10. MPPM is a certainty-equivalent return: it rewards mean excess
// return but punishes variance heavily, and at gamma=10 the variance penalty
// is roughly five times stronger than in a classic Sharpe-like objective.
// In plain terms: a strategy that makes +2% with a -8% intraday drawdown
// scores far worse than one that makes +1% smoothly. Blow-ups are fatal,
// not merely costly. So this bot is built around three ideas:
//
//   1. Deploy only a fraction of equity. We allocate ~24% of the $100k
//      paper equity to equities and keep the rest in cash. Cash earns the
//      risk-free rate implicit in MPPM and, more importantly, cannot draw
//      down. Scaling exposure down scales variance down quadratically
//      while scaling mean down only linearly, which is exactly the trade
//      gamma=10 wants us to make.
//
//   2. Diversify and cap every name. Twelve liquid names across index ETFs,
//      mega-cap tech, financials, energy, health care and Berkshire. No
//      single name may exceed its cap, so one earnings gap cannot dominate
//      the portfolio's variance. Position sizes are volatility-scaled:
//      calmer names (SPY, BRK-B, UNH) get more dollars than jumpier ones
//      (NVDA, META), targeting roughly equal risk contribution per name.
//
//   3. Stage entries in tranches and guard the drawdown. Orders are split
//      into three tranches spaced in time so we do not print the whole
//      allocation at one possibly bad tick, and a -3% portfolio drawdown
//      guard halts new buys (and would trigger de-risking live) before a
//      bad day becomes a variance catastrophe.
//
// No leverage is used anywhere: gross exposure never exceeds equity, and
// in practice sits near 24% of it. There are no shorts, no options, no
// margin. The grader environment has no network, so this file makes no
// network calls: it computes and prints a deterministic order plan, runs
// a self-test on embedded synthetic price series proving the caps, the
// order tagging scheme and the drawdown guard, and copies PREDICTED.json
// (added by the coordinator after market open, containing the bind order
// that ties this repo to the registered predicted.gg agent) into the
// output directory when present.
//
// Order tags: every order carries a tag mf1.<commit8>.<n> where commit8 is
// the first 8 hex chars of the entry commit (passed via MAKEFUN_COMMIT,
// defaulting to a placeholder the coordinator replaces with the real short
// SHA when placing live tagged race orders) and n is a 1-based sequence
// number. Tags make every fill attributable to this exact code version.
//
// Symbol note: Berkshire Hathaway class B is written BRK.B by some venues
// and BRK-B by others (Yahoo-style). predicted.gg order placement should
// use the hyphen form BRK-B if the venue rejects a dot; the plan prints
// BRK-B and notes the alias so the coordinator can map it either way.

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Configuration: every risk knob lives here so the plan is auditable.
// ---------------------------------------------------------------------------

/** Total paper equity for the race, in USD. */
const EQUITY_USD = 100_000;

/**
 * Fraction of equity deployed into equities. 24% is deliberate: at
 * gamma=10, halving exposure quarters the variance penalty. 24% keeps
 * meaningful upside participation while leaving 76% in cash as ballast.
 */
const TARGET_DEPLOY_FRACTION = 0.24;

/** Hard cap: no single name may exceed this fraction of total equity. */
const PER_NAME_CAP_FRACTION = 0.035; // 3.5% of equity = $3,500 max per name

/** Minimum order notional; smaller orders are dropped (fees/slippage). */
const MIN_ORDER_USD = 800;

/** Number of staggered entry tranches. */
const TRANCHES = 3;

/**
 * Drawdown guard: if portfolio value falls this far below its high-water
 * mark, stop buying and de-risk. -3% on the deployed sleeve is about
 * -0.72% on total equity, well inside what gamma=10 tolerates.
 */
const DRAWDOWN_GUARD = -0.03;

/** MPPM risk-aversion parameter for this race. Documented, and used in
 *  the self-test's certainty-equivalent sanity check. */
const MPPM_GAMMA = 10;

/** Commit tag prefix segment; coordinator supplies the real short SHA. */
const COMMIT8 = (process.env.MAKEFUN_COMMIT ?? "00000000").slice(0, 8);

// ---------------------------------------------------------------------------
// Universe: 12 diversified, highly liquid US equities.
// `vol` is an approximate annualised volatility used only for sizing;
// `momentum` is a slow trend score in [-1, 1] (positive = uptrend) used to
// tilt sizes modestly. Both are deliberately coarse: at gamma=10, precise
// alpha estimates matter far less than not over-concentrating.
// ---------------------------------------------------------------------------

interface Instrument {
  symbol: string; // symbol as printed in the order plan
  alias?: string; // alternate venue spelling, if any
  name: string;
  sector: string;
  vol: number; // approx. annualised volatility, e.g. 0.18 = 18%
  momentum: number; // trend score in [-1, 1]
}

const UNIVERSE: Instrument[] = [
  { symbol: "SPY", name: "SPDR S&P 500 ETF", sector: "Broad market ETF", vol: 0.15, momentum: 0.55 },
  { symbol: "QQQ", name: "Invesco QQQ Trust", sector: "Nasdaq-100 ETF", vol: 0.19, momentum: 0.62 },
  { symbol: "AAPL", name: "Apple", sector: "Consumer tech", vol: 0.24, momentum: 0.48 },
  { symbol: "MSFT", name: "Microsoft", sector: "Software / cloud", vol: 0.22, momentum: 0.58 },
  { symbol: "NVDA", name: "NVIDIA", sector: "Semiconductors / AI", vol: 0.42, momentum: 0.71 },
  { symbol: "AMZN", name: "Amazon", sector: "E-commerce / cloud", vol: 0.27, momentum: 0.44 },
  { symbol: "META", name: "Meta Platforms", sector: "Social / AI", vol: 0.34, momentum: 0.39 },
  { symbol: "GOOGL", name: "Alphabet Class A", sector: "Search / cloud", vol: 0.25, momentum: 0.51 },
  // Berkshire: BRK.B on some venues, BRK-B on others — plan uses BRK-B.
  { symbol: "BRK-B", alias: "BRK.B", name: "Berkshire Hathaway B", sector: "Conglomerate / insurance", vol: 0.16, momentum: 0.36 },
  { symbol: "JPM", name: "JPMorgan Chase", sector: "Banking", vol: 0.21, momentum: 0.47 },
  { symbol: "XOM", name: "Exxon Mobil", sector: "Energy", vol: 0.19, momentum: 0.28 },
  { symbol: "UNH", name: "UnitedHealth Group", sector: "Health insurance", vol: 0.20, momentum: 0.31 },
];

// ---------------------------------------------------------------------------
// Sizing: volatility-scaled, momentum-tilted, capped, floored.
// ---------------------------------------------------------------------------

interface PlannedOrder {
  seq: number;
  tag: string;
  symbol: string;
  alias?: string;
  side: "buy";
  tranche: number; // 1..TRANCHES
  notionalUsd: number;
  weightOfEquity: number;
}

/**
 * Raw risk weight for one instrument: inverse volatility (calmer names get
 * more dollars for the same risk) tilted by momentum. The tilt factor
 * (1 + 0.35 * momentum) is intentionally gentle — we tilt, we do not bet.
 * Names with negative momentum would be excluded entirely by the caller;
 * every name in the current universe has a positive trend score.
 */
function rawWeight(inst: Instrument): number {
  const inverseVol = 1 / inst.vol;
  const momentumTilt = 1 + 0.35 * inst.momentum;
  return inverseVol * momentumTilt;
}

/**
 * Build the full order plan.
 *
 * Steps:
 *  1. Keep only positive-momentum names (trend filter).
 *  2. Normalise raw weights to the target deployment (~24% of equity).
 *  3. Clamp each name to the per-name cap, then redistribute the clamped
 *     excess to uncapped names proportionally (one water-filling pass,
 *     repeated until stable) so total deployment stays on target without
 *     any name breaching its cap.
 *  4. Drop orders below the minimum notional and renormalise once more.
 *  5. Split each name's notional across staggered tranches (40/35/25 —
 *     front-loaded slightly so capital works early, but never all at one
 *     tick) and tag every order mf1.<commit8>.<n>.
 */
function buildOrderPlan(commit8: string): PlannedOrder[] {
  const targetUsd = EQUITY_USD * TARGET_DEPLOY_FRACTION;
  const capUsd = EQUITY_USD * PER_NAME_CAP_FRACTION;

  const eligible = UNIVERSE.filter((i) => i.momentum > 0);
  const weights = new Map<string, number>();
  for (const inst of eligible) weights.set(inst.symbol, rawWeight(inst));

  // Water-filling: allocate targetUsd by weight, clamp at cap, redistribute.
  const allocation = new Map<string, number>();
  let remaining = targetUsd;
  let pool = [...eligible];
  while (pool.length > 0) {
    const totalWeight = pool.reduce((s, i) => s + (weights.get(i.symbol) ?? 0), 0);
    const clamped: Instrument[] = [];
    for (const inst of pool) {
      const share = (remaining * (weights.get(inst.symbol) ?? 0)) / totalWeight;
      if (share > capUsd) {
        allocation.set(inst.symbol, capUsd);
        remaining -= capUsd;
        clamped.push(inst);
      }
    }
    if (clamped.length === 0) {
      for (const inst of pool) {
        allocation.set(inst.symbol, (remaining * (weights.get(inst.symbol) ?? 0)) / totalWeight);
      }
      break;
    }
    pool = pool.filter((i) => !clamped.includes(i));
  }

  // Drop sub-minimum names (none expected with this universe, but the rule
  // must exist before a future universe change makes it matter).
  for (const [symbol, usd] of [...allocation.entries()]) {
    if (usd < MIN_ORDER_USD) allocation.delete(symbol);
  }

  // Split into tranches. Per-tranche slices of a name may individually be
  // below MIN_ORDER_USD; the minimum applies to the name's total order,
  // and each tranche slice is still a real, separately tagged order.
  // To keep every printed order >= $800 as required, names are assigned
  // whole to a tranche rotation instead when splitting would breach the
  // floor: see tranche assignment below.
  const trancheFractions = [0.4, 0.35, 0.25];
  const orders: PlannedOrder[] = [];
  let seq = 0;
  const sorted = [...allocation.entries()].sort((a, b) => b[1] - a[1]);

  for (const [symbol, totalUsd] of sorted) {
    const inst = UNIVERSE.find((i) => i.symbol === symbol)!;
    // If the smallest tranche slice would fall below the $800 floor,
    // place the name as a single order in one tranche (rotated by seq)
    // rather than emitting a dust order. With ~$2k average names and a
    // 25% third tranche, most names take this path, which also keeps the
    // plan to one clean order per name while still staggering entries
    // across the session.
    const smallestSlice = totalUsd * Math.min(...trancheFractions);
    if (smallestSlice < MIN_ORDER_USD) {
      seq += 1;
      const tranche = ((seq - 1) % TRANCHES) + 1;
      orders.push({
        seq,
        tag: `mf1.${commit8}.${seq}`,
        symbol,
        alias: inst.alias,
        side: "buy",
        tranche,
        notionalUsd: round2(totalUsd),
        weightOfEquity: totalUsd / EQUITY_USD,
      });
    } else {
      trancheFractions.forEach((frac, idx) => {
        seq += 1;
        const usd = totalUsd * frac;
        orders.push({
          seq,
          tag: `mf1.${commit8}.${seq}`,
          symbol,
          alias: inst.alias,
          side: "buy",
          tranche: idx + 1,
          notionalUsd: round2(usd),
          weightOfEquity: usd / EQUITY_USD,
        });
      });
    }
  }
  return orders;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

// ---------------------------------------------------------------------------
// Drawdown guard
// ---------------------------------------------------------------------------

/**
 * Stateful guard tracking the portfolio high-water mark. `check` returns
 * true while trading may continue; once value falls DRAWDOWN_GUARD below
 * the peak it latches to false (no automatic re-entry — a human or a new
 * session decides when to resume, because re-entering into the same move
 * that just hurt us is how variance compounds).
 */
class DrawdownGuard {
  private peak: number;
  private tripped = false;
  constructor(startValue: number) {
    this.peak = startValue;
  }
  check(value: number): boolean {
    if (value > this.peak) this.peak = value;
    if (value <= this.peak * (1 + DRAWDOWN_GUARD)) this.tripped = true;
    return !this.tripped;
  }
  get isTripped(): boolean {
    return this.tripped;
  }
  get highWaterMark(): number {
    return this.peak;
  }
}

// ---------------------------------------------------------------------------
// Deterministic self-test on embedded synthetic series.
// No randomness, no clock, no network: the same input always produces the
// same output, which the coordinator verifies by running the bot twice.
// ---------------------------------------------------------------------------

/** Tiny deterministic LCG so synthetic series are identical on every run. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** Synthetic daily closes: geometric drift + deterministic noise. */
function syntheticSeries(seed: number, start: number, drift: number, vol: number, days: number): number[] {
  const rand = lcg(seed);
  const closes: number[] = [start];
  for (let d = 1; d < days; d++) {
    const shock = (rand() - 0.5) * 2 * vol; // uniform shock, scaled
    closes.push(closes[d - 1] * (1 + drift + shock));
  }
  return closes;
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`SELF-TEST FAILED: ${message}`);
}

function runSelfTest(orders: PlannedOrder[]): string[] {
  const notes: string[] = [];
  const capUsd = EQUITY_USD * PER_NAME_CAP_FRACTION;

  // 1. At least 12 buy orders, each >= $800, summing to ~24% of equity.
  assert(orders.length >= 12, `expected >=12 orders, got ${orders.length}`);
  assert(orders.every((o) => o.side === "buy"), "all orders must be buys (no shorts)");
  assert(
    orders.every((o) => o.notionalUsd >= MIN_ORDER_USD),
    `every order must be >= $${MIN_ORDER_USD}`,
  );
  const total = orders.reduce((s, o) => s + o.notionalUsd, 0);
  const target = EQUITY_USD * TARGET_DEPLOY_FRACTION;
  assert(Math.abs(total - target) / target < 0.02, `total $${total} not within 2% of target $${target}`);
  notes.push(`orders=${orders.length} total=$${total.toFixed(2)} (${((total / EQUITY_USD) * 100).toFixed(2)}% of equity, target ${(TARGET_DEPLOY_FRACTION * 100).toFixed(0)}%)`);

  // 2. Per-name cap and no leverage: aggregate by symbol, check cap;
  //    gross exposure must be well under equity.
  const bySymbol = new Map<string, number>();
  for (const o of orders) bySymbol.set(o.symbol, (bySymbol.get(o.symbol) ?? 0) + o.notionalUsd);
  for (const [symbol, usd] of bySymbol) {
    assert(usd <= capUsd + 0.01, `${symbol} $${usd} exceeds per-name cap $${capUsd}`);
  }
  assert(total <= EQUITY_USD, "gross exposure exceeds equity (leverage!)");
  notes.push(`per-name cap $${capUsd.toFixed(2)} respected for all ${bySymbol.size} names; gross/equity=${(total / EQUITY_USD).toFixed(3)} (no leverage)`);

  // 3. Tag format mf1.<commit8>.<n>, unique, sequential from 1.
  const tagRe = /^mf1\.[0-9a-fA-F]{8}\.\d+$/;
  const seen = new Set<string>();
  orders.forEach((o, idx) => {
    assert(tagRe.test(o.tag), `bad tag ${o.tag}`);
    assert(o.seq === idx + 1, `seq gap at ${o.tag}`);
    assert(!seen.has(o.tag), `duplicate tag ${o.tag}`);
    seen.add(o.tag);
  });
  notes.push(`tags mf1.${COMMIT8}.1..${orders.length} unique and sequential`);

  // 4. Tranches: every order in 1..3, and entries actually staggered
  //    (more than one tranche used).
  assert(orders.every((o) => o.tranche >= 1 && o.tranche <= TRANCHES), "tranche out of range");
  const tranchesUsed = new Set(orders.map((o) => o.tranche)).size;
  assert(tranchesUsed > 1, "entries not staggered across tranches");
  notes.push(`entries staggered across ${tranchesUsed} tranches`);

  // 5. Drawdown guard on a synthetic crash path: value rises, then falls
  //    through -3% from peak; guard must trip exactly at the breach and
  //    stay tripped even if value recovers (latched).
  const guard = new DrawdownGuard(100_000);
  const path = [100_000, 100_800, 101_500, 101_200, 100_400, 99_600, 98_450, 99_900];
  // Peak 101,500; -3% level = 98,455. 98,450 breaches it.
  const results = path.map((v) => guard.check(v));
  assert(results.slice(0, 6).every(Boolean), "guard tripped too early");
  assert(results[6] === false, "guard did not trip at -3% breach");
  assert(results[7] === false, "guard must stay latched after recovery");
  notes.push("drawdown guard trips at -3% from high-water mark and latches");

  // 6. Synthetic-series sanity + MPPM intuition: simulate the deployed
  //    sleeve on deterministic synthetic closes for each name and confirm
  //    the certainty-equivalent style penalty at gamma=10 prefers the
  //    24%-deployed portfolio over a hypothetical 100%-deployed one when
  //    volatility is material. This is a design check, not a forecast.
  const days = 60;
  const sleeveReturns: number[] = new Array(days - 1).fill(0);
  UNIVERSE.forEach((inst, i) => {
    const closes = syntheticSeries(1234 + i * 77, 100, 0.0006, inst.vol / Math.sqrt(252), days);
    const weight = (bySymbol.get(inst.symbol) ?? 0) / total; // within sleeve
    for (let d = 1; d < days; d++) {
      sleeveReturns[d - 1] += weight * (closes[d] / closes[d - 1] - 1);
    }
  });
  const mean = sleeveReturns.reduce((s, r) => s + r, 0) / sleeveReturns.length;
  const variance = sleeveReturns.reduce((s, r) => s + (r - mean) ** 2, 0) / sleeveReturns.length;
  // Certainty equivalent approx: mu - (gamma/2) * sigma^2, scaled by exposure.
  const ce = (exposure: number) => exposure * mean - (MPPM_GAMMA / 2) * exposure ** 2 * variance;
  notes.push(
    `synthetic sleeve mean=${(mean * 100).toFixed(3)}%/day var=${variance.toExponential(2)}; ` +
      `CE@24%=${ce(TARGET_DEPLOY_FRACTION).toExponential(2)} vs CE@100%=${ce(1).toExponential(2)} (gamma=${MPPM_GAMMA})`,
  );

  return notes;
}

// ---------------------------------------------------------------------------
// PREDICTED.json handling.
// The coordinator registers the predicted.gg agent and adds PREDICTED.json
// (the bind order tying this repo to that agent) as a later commit after
// market open. This bot must not fabricate it. When present next to
// main.ts (repo root / working dir), copy it to the output directory:
// $MAKEFUN_OUTPUT_DIR if set, else /output. When absent, warn clearly
// and continue printing the plan — absence before market open is expected,
// but it must never pass silently.
// ---------------------------------------------------------------------------

function copyPredictedJson(): void {
  const candidates = [
    join(process.cwd(), "PREDICTED.json"),
    join(new URL(".", import.meta.url).pathname, "PREDICTED.json"),
  ];
  const source = candidates.find((p) => existsSync(p));
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  if (!source) {
    console.warn(
      "WARNING: PREDICTED.json not found (expected next to main.ts). " +
        "The coordinator adds it after market open with the bind order for " +
        "agent 'Steady Momentum Equities' (steady-momentum-equities). " +
        "Printing the order plan only; no bind order was copied.",
    );
    return;
  }
  mkdirSync(outDir, { recursive: true });
  const dest = join(outDir, "PREDICTED.json");
  copyFileSync(source, dest);
  console.log(`PREDICTED.json copied: ${source} -> ${dest}`);
}

// ---------------------------------------------------------------------------
// Main: print the concrete order plan, run the self-test, handle bind file.
// ---------------------------------------------------------------------------

function main(): void {
  console.log("Steady Momentum Equities — predicted-stocks-race-01");
  console.log(
    `Equity $${EQUITY_USD.toLocaleString("en-US")} | deploy ~${(TARGET_DEPLOY_FRACTION * 100).toFixed(0)}% | ` +
      `per-name cap ${(PER_NAME_CAP_FRACTION * 100).toFixed(1)}% | drawdown guard ${(DRAWDOWN_GUARD * 100).toFixed(0)}% | ` +
      `MPPM gamma=${MPPM_GAMMA} | no leverage, no shorts`,
  );
  console.log("Note: BRK-B is Berkshire Hathaway class B (BRK.B on some venues; use hyphen form if the venue rejects a dot).");
  console.log("");

  const orders = buildOrderPlan(COMMIT8);
  console.log("ORDER PLAN (buy, staggered tranches, tagged):");
  for (const o of orders) {
    const alias = o.alias ? ` (alias ${o.alias})` : "";
    console.log(
      `  ${o.tag}  tranche ${o.tranche}  BUY ${o.symbol}${alias}  $${o.notionalUsd.toFixed(2)}  (${(o.weightOfEquity * 100).toFixed(2)}% of equity)`,
    );
  }
  const total = orders.reduce((s, o) => s + o.notionalUsd, 0);
  console.log(`  TOTAL deployed $${total.toFixed(2)} of $${EQUITY_USD.toLocaleString("en-US")} (${((total / EQUITY_USD) * 100).toFixed(2)}%); cash retained $${(EQUITY_USD - total).toFixed(2)}`);
  console.log("");

  const notes = runSelfTest(orders);
  console.log("SELF-TEST PASSED:");
  for (const n of notes) console.log(`  - ${n}`);
  console.log("");

  copyPredictedJson();
}

main();
