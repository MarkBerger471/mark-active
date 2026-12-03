/**
 * Insulin bolus calculator — Phase 1 (decision support + logbook).
 *
 * ⚠️ SAFETY: This applies STANDARD bolus math to the user's OWN clinician-
 * informed parameters. It does not invent dosing. Every proposal is shown with
 * its full breakdown and must be reviewed by the user. Hard guards: low-glucose
 * lockout, max-dose cap, insulin-on-board subtraction, stale-data warnings.
 *
 * Standard mealtime bolus (rapid-acting / Fiasp):
 *   carb bolus       = meal_carbs / ICR              (ICR = g carb per unit)
 *   correction bolus = (glucose − target) / ISF       (ISF = mg/dL per unit)
 *   proposed         = (carb + correction) · trendAdj − IOB   (floored 0, capped)
 *
 * ICR/ISF differ by time of day (dawn phenomenon → morning more resistant).
 */

export type TimeBlock = 'morning' | 'evening';

export interface InsulinSettings {
  icrMorning: number;   // g carb per unit, morning block
  icrEvening: number;   // g carb per unit, evening block
  isfMorning: number;   // mg/dL dropped per unit, morning block
  isfEvening: number;   // mg/dL dropped per unit, evening block
  targetLow: number;    // mg/dL — bottom of in-range
  targetHigh: number;   // mg/dL — top of in-range (correct only above this)
  targetMid: number;    // mg/dL — glucose we correct toward
  cutoverHour: number;  // hour (0-23) where morning block flips to evening
  maxDose: number;      // hard cap on a single proposed dose (units)
  diaHours: number;     // duration of insulin action for IOB (Fiasp ≈ 4h)
  checkAfterHours: number; // verify glucose this long after a dose (e.g. 3h)
  basalDose: number;    // long-acting basal units/day — CONTEXT ONLY. Feeds the
                        // TDD plausibility cross-check + endo report. It is
                        // NEVER part of the bolus math (basal is background
                        // insulin; subtracting it from a meal bolus would
                        // under-dose). 0 = not set.
  typicalBolus: number; // typical total bolus units/day for the TDD check.
                        // 0 = derive from the logged doses (needs ~2 weeks of
                        // complete logging to be accurate). CONTEXT ONLY.
  learningMode: boolean; // opt-in: apply the learned ICR/ISF to the SUGGESTED
                         // dose. Never auto-doses — you still set your own units.
  learnSpeed: number;    // fast-learner adaptation speed 0..1 (default 0.7).
                         // Higher = yesterday's miss corrects more of tomorrow.
  sleepModifier: boolean; // opt-in: nudge today's ICR/ISF from last night's
                         // sleep (poor sleep → dose stronger). Suggestion only.
}

// Seeded conservatively (biased toward under-dosing) from the user's ISF via
// the clinical 500-rule (ICR ≈ 0.28·ISF), rounded UP to err safe. All editable.
export const DEFAULT_INSULIN_SETTINGS: InsulinSettings = {
  icrMorning: 7,
  icrEvening: 12,
  isfMorning: 20,
  isfEvening: 40,
  targetLow: 80,
  targetHigh: 120,
  targetMid: 100,
  cutoverHour: 12,
  maxDose: 15,
  diaHours: 4,
  checkAfterHours: 3,
  basalDose: 0,
  typicalBolus: 0,
  learningMode: false,
  learnSpeed: 0.7,
  sleepModifier: false,
};

// Rough plausibility cross-check on ICR/ISF from the classic total-daily-dose
// rules — GUIDANCE ONLY, never used in the dose calculation:
//   TDD  = basal + average daily bolus
//   ICR  ≈ 500 / TDD   (500-rule, g carb per unit)
//   ISF  ≈ 1800 / TDD  (1800-rule for rapid-acting, mg/dL per unit)
//   basal ≈ 40–60 % of TDD
// Flags settings that sit far outside these ballparks so the user can sanity-
// check them with their endocrinologist.
export interface TddCheck {
  tdd: number;
  basalPct: number;
  expectedICR: number;
  expectedISF: number;
  reliable: boolean;   // false when no bolus data yet (TDD would be basal-only)
  notes: string[];
}

export function tddSanityCheck(settings: InsulinSettings, avgDailyBolus: number): TddCheck | null {
  const basal = settings.basalDose || 0;
  if (basal <= 0) return null;
  const bolus = Math.max(0, avgDailyBolus);
  const tdd = basal + bolus;
  const basalPct = (basal / tdd) * 100;
  const expectedICR = 500 / tdd;
  const expectedISF = 1800 / tdd;
  if (bolus <= 0) {
    return { tdd, basalPct, expectedICR, expectedISF, reliable: false,
      notes: ['No recent bolus logged yet — TDD is basal-only, so the ICR/ISF cross-check is skipped.'] };
  }
  const icrAvg = (settings.icrMorning + settings.icrEvening) / 2;
  const isfAvg = (settings.isfMorning + settings.isfEvening) / 2;
  const notes: string[] = [];
  if (basalPct < 30) notes.push(`Basal is ${Math.round(basalPct)}% of TDD (typical 40–60%) — basal may be low or bolus high.`);
  else if (basalPct > 65) notes.push(`Basal is ${Math.round(basalPct)}% of TDD (typical 40–60%) — basal may be high or bolus low.`);
  if (icrAvg > expectedICR * 1.5 || icrAvg < expectedICR * 0.6) notes.push(`Your ICR (avg ~${icrAvg.toFixed(0)} g/u) is far from the 500-rule estimate (~${expectedICR.toFixed(1)} g/u).`);
  if (isfAvg > expectedISF * 1.6 || isfAvg < expectedISF * 0.6) notes.push(`Your ISF (avg ~${isfAvg.toFixed(0)} mg/dL/u) is far from the 1800-rule estimate (~${expectedISF.toFixed(0)}).`);
  return { tdd, basalPct, expectedICR, expectedISF, reliable: true, notes };
}

export interface InsulinDose {
  id: string;
  kind: 'dose';
  timestamp: string;    // ISO — when the bolus was given
  mealName: string;
  mealCarbs: number;
  glucoseBefore: number; // mg/dL at dose time
  trendBefore?: number;  // 1-5 CGM trend arrow
  block: TimeBlock;
  proposedUnits: number;
  actualUnits: number;   // what the user actually injected
  breakdown: DoseBreakdown;
  // Filled in ~checkAfterHours later from CGM history:
  verify?: {
    at: string;          // ISO time of the reading used
    glucoseAfter: number;
    status: 'on-target' | 'high' | 'low';
    confounded: boolean; // true if a rescue-carb event fell in the window
  };
}

export interface RescueEvent {
  id: string;
  kind: 'rescue';
  timestamp: string;
  carbs: number;         // rescue carbs eaten to treat a low
  note?: string;
}

export type InsulinEvent = InsulinDose | RescueEvent;

export interface DoseBreakdown {
  carbBolus: number;
  correctionBolus: number;
  trendAdjPct: number;   // e.g. +10, -20
  iob: number;
  icr: number;
  isf: number;
  sensitivityFactor: number; // same-day ICR/ISF multiplier (1 = none)
}

export interface BolusProposal {
  proposed: number;      // final units, rounded, capped, floored
  block: TimeBlock;
  breakdown: DoseBreakdown;
  warnings: string[];
  lockout: boolean;      // true = do NOT bolus for correction (treat low first)
  stale: boolean;        // glucose reading too old to trust
}

export function timeBlock(date: Date, cutoverHour: number): TimeBlock {
  return date.getHours() < cutoverHour ? 'morning' : 'evening';
}

/**
 * Insulin-on-board from recent Fiasp doses. Linear decay over DIA — simple and
 * hand-verifiable. Slightly conservative for stacking purposes at the tail.
 */
export function calcIOB(doses: InsulinDose[], now: Date, diaHours: number): number {
  let iob = 0;
  const nowMs = now.getTime();
  for (const d of doses) {
    const rawH = (nowMs - new Date(d.timestamp).getTime()) / 3600000;
    // The caller's clock only ticks every 10-30s, so a dose logged a moment ago
    // can look slightly "in the future". Count it in full rather than skip it.
    if (!isFinite(rawH) || rawH < -5 / 60) continue;
    const elapsedH = Math.max(0, rawH);
    if (elapsedH >= diaHours) continue;
    const remaining = 1 - elapsedH / diaHours;
    iob += d.actualUnits * remaining;
  }
  return Math.round(iob * 10) / 10;
}

/**
 * Trend adjustment as a % of the (carb+correction) subtotal, bounded and
 * conservative. Rising glucose → dose slightly up; falling → down + warn.
 */
function trendAdjustment(trendRaw?: number): { pct: number; warn?: string } {
  switch (trendRaw) {
    case 5: return { pct: 10 };                                   // rising fast
    case 4: return { pct: 5 };                                    // rising
    case 2: return { pct: -10, warn: 'Glucose falling — dose reduced; recheck sooner.' };
    case 1: return { pct: -20, warn: 'Glucose falling fast — consider holding/reducing and rechecking before you bolus.' };
    default: return { pct: 0 };                                   // stable / unknown
  }
}

/** Doses are whole units only. */
function roundUnits(x: number): number {
  return Math.round(x);
}

/**
 * Compute the proposed bolus. Pure function — all inputs explicit so it's
 * testable and the UI can show every term.
 */
export function calcBolus(opts: {
  glucose: number;
  glucoseAgeMin: number;   // minutes since the reading
  trendRaw?: number;
  mealCarbs: number;
  now: Date;
  recentDoses: InsulinDose[];
  rescueInLastHour: boolean;
  settings: InsulinSettings;
  // Same-day insulin-sensitivity multiplier (e.g. from last night's sleep).
  // <1 tightens ICR/ISF (dose stronger); 1 = no change. Bounded for safety.
  sensitivityFactor?: number;
}): BolusProposal {
  const { glucose, glucoseAgeMin, trendRaw, mealCarbs, now, recentDoses, rescueInLastHour, settings } = opts;
  const block = timeBlock(now, settings.cutoverHour);
  // Poor sleep → insulin resistance → lower ICR/ISF (more insulin per carb, more
  // per correction). Bounded to ±20% so a bad signal can't dominate the dose.
  const sf = Math.max(0.8, Math.min(1.2, opts.sensitivityFactor ?? 1));
  const icr = (block === 'morning' ? settings.icrMorning : settings.icrEvening) * sf;
  const isf = (block === 'morning' ? settings.isfMorning : settings.isfEvening) * sf;
  const warnings: string[] = [];

  // Setup values that make the maths meaningless (0, empty, NaN) must never
  // turn into a dose: carbs / 0 is Infinity, which used to show the max dose.
  const pos = (x: number) => typeof x === 'number' && isFinite(x) && x > 0;
  if (!pos(icr) || !pos(isf) || !pos(settings.diaHours) || !pos(settings.maxDose)) {
    return {
      proposed: 0, block, lockout: true, stale: false,
      breakdown: { carbBolus: 0, correctionBolus: 0, trendAdjPct: 0, iob: 0, icr: 0, isf: 0, sensitivityFactor: sf },
      warnings: ['Setup is incomplete — ICR, ISF, DIA and max dose must all be above 0. Open setup and fix them.'],
    };
  }

  // Unknown or impossible age (unparseable time, reading "from the future")
  // counts as stale rather than fresh.
  const stale = !isFinite(glucoseAgeMin) || glucoseAgeMin > 15 || glucoseAgeMin < -2;

  // Low glucose: never CORRECT into a low, but if a meal is being logged still
  // show its carb-coverage dose (you're about to eat) — just flag the low.
  const fallingFast = trendRaw === 1;
  const low = glucose < settings.targetLow || (glucose < settings.targetMid && fallingFast);

  const carbBolus = mealCarbs > 0 ? mealCarbs / icr : 0;
  // Signed correction toward target-mid: POSITIVE above range (bring a high
  // down), NEGATIVE below targetLow (hold back insulin so the meal you're about
  // to eat lifts you out of the low). In-range → no correction. The final
  // proposal is floored at 0, so a negative correction can only ever REDUCE the
  // dose — it never injects "negative" insulin.
  const rawCorrection =
    glucose > settings.targetHigh ? (glucose - settings.targetMid) / isf :
    glucose < settings.targetLow  ? (glucose - settings.targetMid) / isf :
    0;
  // An old reading must not ADD insulin: drop a positive correction when stale
  // (a negative one only reduces the dose, so it stays).
  const correctionBolus = stale && rawCorrection > 0 ? 0 : rawCorrection;
  if (stale) {
    const age = isFinite(glucoseAgeMin) && glucoseAgeMin >= 0 ? `${Math.round(glucoseAgeMin)} min old` : 'of unknown age';
    warnings.push(rawCorrection > 0
      ? `Glucose reading is ${age} — correction left out, carbs only. Refresh before dosing.`
      : `Glucose reading is ${age} — refresh before dosing.`);
  }

  if (low) {
    if (carbBolus <= 0) {
      warnings.unshift(`Glucose ${glucose} is low — nothing to dose. Treat the low.`);
    } else if (correctionBolus < 0) {
      warnings.unshift(`Glucose ${glucose} is low — meal dose cut by ${Math.abs(correctionBolus).toFixed(1)}u so the food lifts you. Keep fast carbs handy if the meal is slow.`);
    } else {
      warnings.unshift(`Glucose ${glucose} is low — dosing only the meal's carbs. Keep fast carbs handy.`);
    }
  }

  const { pct: trendPct, warn: trendWarn } = trendAdjustment(trendRaw);
  if (trendWarn) warnings.push(trendWarn);

  const subtotal = (carbBolus + correctionBolus) * (1 + trendPct / 100);
  const iob = calcIOB(recentDoses, now, settings.diaHours);
  if (iob > 0) warnings.push(`${iob}u insulin still active (IOB) — subtracted to avoid stacking.`);

  let proposed = roundUnits(Math.max(0, subtotal - iob));

  if (proposed > settings.maxDose) {
    proposed = settings.maxDose;
    warnings.push(`Hit your ${settings.maxDose}u cap — verify carefully.`);
  }
  if (rescueInLastHour) {
    warnings.push('Recent rescue carbs — this event is excluded from learning so it doesn\'t skew your ratios.');
  }

  // Lockout only when low AND there's nothing to safely propose (no carbs).
  const lockout = low && carbBolus <= 0;

  return {
    proposed, block, lockout, stale,
    breakdown: {
      carbBolus: Math.round(carbBolus * 10) / 10,
      correctionBolus: Math.round(correctionBolus * 10) / 10,
      trendAdjPct: trendPct,
      iob,
      icr: Math.round(icr * 10) / 10,
      isf: Math.round(isf * 10) / 10,
      sensitivityFactor: sf,
    },
    warnings,
  };
}

/**
 * Verify a dose from CGM history ~checkAfterHours later. `historyAt` returns the
 * glucose nearest a given time (or null). `rescueBetween` says whether a rescue
 * event fell in the dose→check window (which confounds the outcome).
 */
export function verifyDose(
  dose: InsulinDose,
  settings: InsulinSettings,
  glucoseAtCheck: number | null,
  rescueInWindow: boolean,
  checkTimeIso: string,
): InsulinDose['verify'] | null {
  if (glucoseAtCheck == null) return null;
  let status: 'on-target' | 'high' | 'low';
  if (glucoseAtCheck < settings.targetLow) status = 'low';
  else if (glucoseAtCheck > settings.targetHigh) status = 'high';
  else status = 'on-target';
  return { at: checkTimeIso, glucoseAfter: glucoseAtCheck, status, confounded: rescueInWindow };
}

/**
 * INFO-ONLY learning signal (Phase 1 does not auto-change parameters). From
 * clean, verified, non-confounded doses where glucose started roughly in range
 * (so the dose was ~all carb bolus), back-calculate the ICR that would have
 * landed the 3h glucose on target. Returns the median per block + sample count.
 *
 * Logic: if a meal's carb bolus left glucose HIGH at 3h, the effective ICR was
 * too weak (needs fewer g/unit); if LOW, too strong. We nudge the implied ICR
 * by the correction the miss implies, then aggregate.
 */
export function estimateEmpiricalICR(
  doses: InsulinDose[],
  settings: InsulinSettings,
): { morning?: { icr: number; n: number }; evening?: { icr: number; n: number } } {
  const perBlock: Record<TimeBlock, number[]> = { morning: [], evening: [] };

  for (const d of doses) {
    if (!d.verify || d.verify.confounded) continue;
    if (d.actualUnits <= 0 || d.mealCarbs <= 0) continue;
    // Only use doses that started near range so the dose is ~all carb coverage.
    if (d.glucoseBefore > settings.targetHigh + 20 || d.glucoseBefore < settings.targetLow) continue;
    const isf = d.block === 'morning' ? settings.isfMorning : settings.isfEvening;
    // Units that WOULD have hit target: actual ± the miss the 3h glucose implies.
    // glucoseAfter above mid → we under-dosed → needed extra = (after−mid)/isf.
    const miss = (d.verify.glucoseAfter - settings.targetMid) / isf; // +ve = needed more
    const idealUnits = d.actualUnits + miss;
    if (idealUnits <= 0) continue;
    const impliedIcr = d.mealCarbs / idealUnits;
    if (impliedIcr > 0 && impliedIcr < 60) perBlock[d.block].push(impliedIcr);
  }

  const median = (arr: number[]) => {
    if (arr.length === 0) return undefined;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  const out: { morning?: { icr: number; n: number }; evening?: { icr: number; n: number } } = {};
  const mm = median(perBlock.morning); if (mm != null) out.morning = { icr: Math.round(mm * 10) / 10, n: perBlock.morning.length };
  const me = median(perBlock.evening); if (me != null) out.evening = { icr: Math.round(me * 10) / 10, n: perBlock.evening.length };
  return out;
}

export interface LearnedICR { icr: number; seed: number; n: number; }
export interface LearnedISF { isf: number; seed: number; n: number; }

function medianOf(arr: number[]): number | undefined {
  if (arr.length === 0) return undefined;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ── FAST LEARNER ────────────────────────────────────────────────────────────
// Single-outcome, direction-gated EWMA. Instead of a slow bounded average, each
// clean verified outcome corrects the running estimate toward what that outcome
// implies, at `learnSpeed` (default 0.7 → yesterday's miss is mostly fixed by
// tomorrow). No cap. The seed's influence fades in ~3-4 outcomes at speed 0.7,
// so the estimate is dominated by RECENT outcomes — right for a drifting system.
//
// Safety is unchanged and lives elsewhere: 15u max-dose cap, low-glucose
// lockout, and the user approving every dose. This only moves the SUGGESTION.

const LEARN_WINDOW_DAYS = 14;   // outcomes older than this are stale → ignored
const DEFAULT_LEARN_SPEED = 0.7;

interface RatioOutcome { implied: number; dir: -1 | 0 | 1; ts: number }

// Replay clean outcomes oldest→newest with EWMA. Direction gating: a consistent
// miss (this outcome agrees in direction with the previous) corrects at full
// speed; a contradictory/first outcome corrects at half speed (noise damping).
function replayFast(seed: number, outs: RatioOutcome[], speed: number): { value: number; n: number } {
  const cutoff = Date.now() - LEARN_WINDOW_DAYS * 86400000;
  const recent = outs.filter(o => o.ts >= cutoff).sort((a, b) => a.ts - b.ts);
  let est = seed;
  let prevDir: -1 | 0 | 1 = 0;
  for (const o of recent) {
    // Full speed by default (one clean miss corrects most of tomorrow). Damp
    // ONLY when this outcome contradicts the previous direction (high→low or
    // vice versa) — that's noise/overshoot, not a regime change.
    const contradicts = prevDir !== 0 && o.dir !== 0 && o.dir !== prevDir;
    const step = contradicts ? speed * 0.5 : speed;
    est = (1 - step) * est + step * o.implied;
    if (est < 1) est = 1;               // ratio must stay positive
    if (o.dir !== 0) prevDir = o.dir;
  }
  return { value: Math.round(est * 10) / 10, n: recent.length };
}

// Per-outcome implied ICR (what carb ratio would have hit target) + miss
// direction, for ONE clean near-range-start meal dose. Returns null when the
// dose doesn't qualify (unverified, confounded, correction-only, started out of
// the learnable range, or an implausible implied ratio).
function icrOutcomeOf(d: InsulinDose, settings: InsulinSettings): RatioOutcome | null {
  if (!d.verify || d.verify.confounded) return null;
  if (d.actualUnits <= 0 || d.mealCarbs <= 0) return null;
  if (d.glucoseBefore > settings.targetHigh + 20 || d.glucoseBefore < settings.targetLow) return null;
  const isf = d.block === 'morning' ? settings.isfMorning : settings.isfEvening;
  const after = d.verify.glucoseAfter;
  const idealUnits = d.actualUnits + (after - settings.targetMid) / isf;
  if (idealUnits <= 0) return null;
  const implied = d.mealCarbs / idealUnits;
  if (!(implied > 0 && implied < 60)) return null;
  const dir: -1 | 0 | 1 = after > settings.targetHigh ? 1 : after < settings.targetLow ? -1 : 0;
  return { implied, dir, ts: new Date(d.timestamp).getTime() };
}

// Per-outcome implied ICR + miss direction, grouped by time block.
function icrOutcomes(doses: InsulinDose[], settings: InsulinSettings): Record<TimeBlock, RatioOutcome[]> {
  const per: Record<TimeBlock, RatioOutcome[]> = { morning: [], evening: [] };
  for (const d of doses) {
    const o = icrOutcomeOf(d, settings);
    if (o) per[d.block].push(o);
  }
  return per;
}

export function learnedICRs(
  doses: InsulinDose[],
  settings: InsulinSettings,
): { morning?: LearnedICR; evening?: LearnedICR } {
  const speed = settings.learnSpeed ?? DEFAULT_LEARN_SPEED;
  const outs = icrOutcomes(doses, settings);
  const out: { morning?: LearnedICR; evening?: LearnedICR } = {};
  (['morning', 'evening'] as TimeBlock[]).forEach(block => {
    const seed = block === 'morning' ? settings.icrMorning : settings.icrEvening;
    if (seed <= 0) return;
    const r = replayFast(seed, outs[block], speed);
    if (r.n > 0) out[block] = { icr: r.value, seed, n: r.n };
  });
  return out;
}

/**
 * Per-MEAL learned ICR. The pooled morning/evening ICR mixes very different
 * meals — a 62 g breakfast and a 28 g lunch both live in the "morning" block —
 * so the fast learner ends up applying whichever meal you dosed most recently to
 * the next one (breakfast's ratio leaks onto lunch). Learning each meal from its
 * OWN verified outcomes keeps them apart. Suggestion only; same safety as
 * learnedICRs (single-outcome EWMA, floored ≥1, user approves every dose).
 */
export function learnedMealICRs(
  doses: InsulinDose[],
  settings: InsulinSettings,
): Record<string, LearnedICR> {
  const speed = settings.learnSpeed ?? DEFAULT_LEARN_SPEED;
  const byMeal: Record<string, RatioOutcome[]> = {};
  const seedFor: Record<string, number> = {};
  for (const d of doses) {
    const o = icrOutcomeOf(d, settings);
    if (!o) continue;
    if (!byMeal[d.mealName]) byMeal[d.mealName] = [];
    byMeal[d.mealName].push(o);
    // A given meal is always the same block, so its seed is stable.
    seedFor[d.mealName] = d.block === 'morning' ? settings.icrMorning : settings.icrEvening;
  }
  const out: Record<string, LearnedICR> = {};
  for (const name of Object.keys(byMeal)) {
    const seed = seedFor[name];
    if (!seed || seed <= 0) continue;
    const r = replayFast(seed, byMeal[name], speed);
    if (r.n > 0) out[name] = { icr: r.value, seed, n: r.n };
  }
  return out;
}

/**
 * Implied ISF from CORRECTION-dominated verified outcomes only: glucose started
 * high (> targetHigh) with carbs ≈ 0, so the 3h change is (mostly) the insulin's
 * own drop rather than a carb+correction mix.  impliedISF = (before − after)/units.
 * Meals (carbs > 0) are excluded — their dose blends carb + correction and would
 * contaminate the estimate.
 */
export function estimateEmpiricalISF(
  doses: InsulinDose[],
  settings: InsulinSettings,
): { morning?: { isf: number; n: number }; evening?: { isf: number; n: number } } {
  const perBlock: Record<TimeBlock, number[]> = { morning: [], evening: [] };
  for (const d of doses) {
    if (!d.verify || d.verify.confounded) continue;
    if (d.actualUnits <= 0 || d.mealCarbs > 0) continue;         // correction-only
    if (d.glucoseBefore <= settings.targetHigh) continue;        // must have been high
    const impliedIsf = (d.glucoseBefore - d.verify.glucoseAfter) / d.actualUnits;
    if (impliedIsf > 0 && impliedIsf < 200) perBlock[d.block].push(impliedIsf);
  }
  const out: { morning?: { isf: number; n: number }; evening?: { isf: number; n: number } } = {};
  const mm = medianOf(perBlock.morning); if (mm != null) out.morning = { isf: Math.round(mm * 10) / 10, n: perBlock.morning.length };
  const me = medianOf(perBlock.evening); if (me != null) out.evening = { isf: Math.round(me * 10) / 10, n: perBlock.evening.length };
  return out;
}

// Per-outcome implied ISF (what correction factor would have hit target) + miss
// direction, for clean correction-only events (high start, no carbs).
function isfOutcomes(doses: InsulinDose[], settings: InsulinSettings): Record<TimeBlock, RatioOutcome[]> {
  const per: Record<TimeBlock, RatioOutcome[]> = { morning: [], evening: [] };
  for (const d of doses) {
    if (!d.verify || d.verify.confounded) continue;
    if (d.actualUnits <= 0 || d.mealCarbs > 0) continue;
    if (d.glucoseBefore <= settings.targetHigh) continue;
    const after = d.verify.glucoseAfter;
    const implied = (d.glucoseBefore - after) / d.actualUnits;
    if (!(implied > 0 && implied < 200)) continue;
    const dir: -1 | 0 | 1 = after > settings.targetHigh ? 1 : after < settings.targetLow ? -1 : 0;
    per[d.block].push({ implied, dir, ts: new Date(d.timestamp).getTime() });
  }
  return per;
}

/** Fast single-outcome ISF learner (see learnedICRs). Suggestion only. */
export function learnedISFs(
  doses: InsulinDose[],
  settings: InsulinSettings,
): { morning?: LearnedISF; evening?: LearnedISF } {
  const speed = settings.learnSpeed ?? DEFAULT_LEARN_SPEED;
  const outs = isfOutcomes(doses, settings);
  const out: { morning?: LearnedISF; evening?: LearnedISF } = {};
  (['morning', 'evening'] as TimeBlock[]).forEach(block => {
    const seed = block === 'morning' ? settings.isfMorning : settings.isfEvening;
    if (seed <= 0) return;
    const r = replayFast(seed, outs[block], speed);
    if (r.n > 0) out[block] = { isf: r.value, seed, n: r.n };
  });
  return out;
}

// ── SLEEP → SAME-DAY SENSITIVITY ────────────────────────────────────────────
/**
 * Insulin-sensitivity multiplier for TODAY from last night's Oura sleep score.
 * Short/poor sleep raises next-day insulin resistance ~11–20% (well documented),
 * so we tighten ICR/ISF (factor < 1 = dose stronger). We only ever TIGHTEN for a
 * bad night — never loosen for a great one — so an uncertain signal can't cause
 * under-dosing. Capped at `maxAdj`. Suggestion only; the user approves every dose.
 */
export function sleepSensitivityFactor(sleepScore: number | undefined, maxAdj = 0.15): number {
  if (sleepScore == null || !isFinite(sleepScore)) return 1;
  const good = 80, poor = 50;
  if (sleepScore >= good) return 1;
  const frac = Math.min(1, (good - sleepScore) / (good - poor));
  return Math.round((1 - maxAdj * frac) * 100) / 100;
}

// ── BEDTIME NOCTURNAL-LOW FORECAST ──────────────────────────────────────────
export interface NightLowRisk {
  level: 'low' | 'moderate' | 'elevated' | 'high';
  projectedNadir: number;   // mg/dL the still-active insulin (+trend) could reach
  snackCarbs: number;       // slow carbs suggested to hold above target overnight
  note: string;
}
/**
 * Forecast overnight-low risk at bedtime — the thing a pure CGM app can't do,
 * because it needs your INSULIN context. Standard, hand-checkable math:
 * still-active insulin can drop you ~ IOB × ISF; a falling trend adds a nudge.
 * An optional recent base rate (lows on N of the last M nights) bumps the level.
 */
export function predictNightLow(opts: {
  glucose: number; trendRaw?: number; iob: number; settings: InsulinSettings;
  histNights?: number; histLows?: number;
}): NightLowRisk {
  const { glucose, trendRaw, iob, settings } = opts;
  const isf = settings.isfEvening;
  const trendDrop = trendRaw === 1 ? 25 : trendRaw === 2 ? 12 : 0;
  const projectedNadir = Math.round(glucose - iob * isf - trendDrop);
  const margin = projectedNadir - settings.targetLow;
  const order: NightLowRisk['level'][] = ['low', 'moderate', 'elevated', 'high'];
  let level: NightLowRisk['level'] = margin < 0 ? 'high' : margin < 12 ? 'elevated' : margin < 30 ? 'moderate' : 'low';
  if (opts.histNights && opts.histLows != null && opts.histLows / opts.histNights >= 0.4) {
    level = order[Math.min(order.length - 1, order.indexOf(level) + 1)];
  }
  const target = settings.targetLow + 15;
  const rise = Math.max(0, target - projectedNadir);
  const snackCarbs = rise > 0 && settings.isfEvening > 0 ? Math.ceil((rise * settings.icrEvening / isf) / 2) * 2 : 0;
  const note = (level === 'high' || level === 'elevated')
    ? `${iob}u active could pull you toward ~${projectedNadir} overnight.`
    : level === 'moderate' ? `Thin margin — ~${projectedNadir} projected before dawn.`
    : `Projected ~${projectedNadir} overnight — comfortable.`;
  return { level, projectedNadir, snackCarbs, note };
}
