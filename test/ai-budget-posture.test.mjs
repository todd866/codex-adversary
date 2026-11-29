// Run: node --test ~/.claude/bin/ai-budget-posture.test.mjs
//
// Budget POSTURE: the dial that sits on top of the deny-gate. The gate only answers
// "may this fan-out start?"; posture answers "how hard should this session be working
// right now?" and is injected on every prompt. Percentages in state are REMAINING.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  projectWeeklyBurn,
  projectFiveHourBurn, computePosture, mergeLiveRateLimits, formatPostureContext,
  recordFiveHourSample, RESERVE_PCT, gateDecision,
} from '../bin/ai-budget-lib.mjs';

const NOW = Date.UTC(2026, 8, 13, 2, 0, 0);          // 12:00 AEST
const sec = (ms) => Math.floor(ms / 1000);
const min = (n) => n * 60_000;

function state(over = {}, nowMs = NOW) {
  return {
    generatedAt: new Date(nowMs).toISOString(),
    claude: {
      fiveHourPct: 80, weeklyPct: 70,
      fiveHourResetsAt: sec(nowMs + min(180)), weeklyResetsAt: sec(nowMs + 4 * 86400_000),
      windowsFetchedAt: nowMs, weeklyTrend: null, fiveHourBurn: null,
      ...over,
    },
    codex: null,
  };
}

// ---------- projectFiveHourBurn ----------

test('burn: fewer than 3 points or under 5 min span → no projection', () => {
  const p = projectFiveHourBurn([{ t: NOW - min(2), fh: 80 }, { t: NOW, fh: 78 }], 78, sec(NOW + min(180)), NOW);
  assert.equal(p.ratePctPerMin, null);
  assert.equal(p.willRunDryBeforeReset, false);
});

test('burn: 1.6%/min for 15 min projects the RESERVE (not 0%) well before a 3h reset', () => {
  const hist = [];
  for (let i = 0; i <= 15; i += 1) hist.push({ t: NOW - min(15 - i), fh: 100 - 1.6 * i });
  const p = projectFiveHourBurn(hist, 76, sec(NOW + min(180)), NOW);
  assert.ok(p.ratePctPerMin > 1.5 && p.ratePctPerMin < 1.7, `rate ${p.ratePctPerMin}`);
  // (76 - RESERVE) / 1.6 ≈ 38 min to the reserve line
  assert.ok(p.minutesToReserve > 35 && p.minutesToReserve < 41, `minutesToReserve ${p.minutesToReserve}`);
  assert.equal(p.willRunDryBeforeReset, true);
});

test('burn: a gentle slope that reaches the reserve only after the reset is not a dry-run risk', () => {
  const hist = [];
  for (let i = 0; i <= 30; i += 1) hist.push({ t: NOW - min(30 - i), fh: 90 - 0.1 * i });
  const p = projectFiveHourBurn(hist, 87, sec(NOW + min(60)), NOW);
  assert.ok(p.ratePctPerMin > 0.09 && p.ratePctPerMin < 0.11);
  assert.equal(p.willRunDryBeforeReset, false);
});

test('burn: a window reset inside the sample span resets the history (rising remaining%)', () => {
  const hist = [{ t: NOW - min(10), fh: 12 }, { t: NOW - min(5), fh: 99 }, { t: NOW, fh: 98 }];
  const p = projectFiveHourBurn(hist, 98, sec(NOW + min(290)), NOW);
  assert.equal(p.willRunDryBeforeReset, false);
});

test('recordFiveHourSample: appends, prunes beyond the lookback, drops pre-reset points', () => {
  let h = [];
  h = recordFiveHourSample(h, { t: NOW - min(200), fh: 50 }, NOW);   // older than lookback
  h = recordFiveHourSample(h, { t: NOW - min(10), fh: 20 }, NOW);
  h = recordFiveHourSample(h, { t: NOW - min(5), fh: 99 }, NOW);     // reset happened here
  h = recordFiveHourSample(h, { t: NOW, fh: 97 }, NOW);
  assert.deepEqual(h.map((p) => p.fh), [99, 97]);
});

// ---------- computePosture ----------

test('posture: healthy window and week → FULL', () => {
  const p = computePosture(state(), NOW);
  assert.equal(p.tier, 'FULL');
});

test('posture: no snapshot → NORMAL (fail to the middle, never to FULL)', () => {
  const p = computePosture(null, NOW);
  assert.equal(p.tier, 'NORMAL');
  assert.match(p.reasons.join(' '), /no budget reading/i);
});

test('posture: a reading older than 15 min → NORMAL with a stale note', () => {
  const p = computePosture(state({ windowsFetchedAt: NOW - min(40) }), NOW);
  assert.equal(p.tier, 'NORMAL');
  assert.match(p.reasons.join(' '), /stale/i);
});

test('posture: 5h at 50% → NORMAL, 30% → LEAN, 15% (the reserve) → HOLD', () => {
  assert.equal(computePosture(state({ fiveHourPct: 50 }), NOW).tier, 'NORMAL');
  assert.equal(computePosture(state({ fiveHourPct: 30 }), NOW).tier, 'LEAN');
  assert.equal(computePosture(state({ fiveHourPct: RESERVE_PCT }), NOW).tier, 'HOLD');
  assert.equal(computePosture(state({ fiveHourPct: 5 }), NOW).tier, 'HOLD');
});

test('posture: 5h still at 85% but burning to the reserve before reset → LEAN, not FULL', () => {
  const burn = { ratePctPerMin: 1.6, minutesToReserve: 44, minutesToReset: 180, willRunDryBeforeReset: true };
  const p = computePosture(state({ fiveHourPct: 85, fiveHourBurn: burn }), NOW);
  assert.equal(p.tier, 'LEAN');
  assert.match(p.reasons.join(' '), /1\.6%\/min/);
});

test('posture: burning to the reserve within 20 min → HOLD regardless of the current %', () => {
  const burn = { ratePctPerMin: 3, minutesToReserve: 12, minutesToReset: 200, willRunDryBeforeReset: true };
  assert.equal(computePosture(state({ fiveHourPct: 50, fiveHourBurn: burn }), NOW).tier, 'HOLD');
});

test('posture: a 5h window resetting within 15 min does not bind — tier comes from the week', () => {
  const soon = sec(NOW + min(10));
  assert.equal(computePosture(state({ fiveHourPct: 8, fiveHourResetsAt: soon }), NOW).tier, 'FULL');
  assert.equal(computePosture(state({ fiveHourPct: 8, fiveHourResetsAt: soon, weeklyPct: 25 }), NOW).tier, 'NORMAL');
});

test('posture: the week is the scarce budget — 25% → NORMAL, 20% → LEAN, 12% → HOLD, even with a full 5h', () => {
  assert.equal(computePosture(state({ weeklyPct: 25 }), NOW).tier, 'NORMAL');
  assert.equal(computePosture(state({ weeklyPct: 20 }), NOW).tier, 'LEAN');
  assert.equal(computePosture(state({ weeklyPct: 12 }), NOW).tier, 'HOLD');
});

test('posture: a dry-trending week reins in ultracode (NORMAL: no Workflow), LEAN only when the week is low', () => {
  // 2026-10-01: a whole afternoon of Opus 5.5 at medium, agents and all, moved the week
  // 41% -> 38%. The burn that empties a week is ultracode's fan-out, which NORMAL already
  // blocks at the gate; LEAN's agent cap was taxing the cheap work instead.
  const dry = { slope: -1e-7, projectedEmptyAt: NOW + 86400_000, willRunDryBeforeReset: true };
  assert.equal(computePosture(state({ weeklyPct: 45, weeklyTrend: dry }), NOW).tier, 'NORMAL');
  assert.equal(computePosture(state({ weeklyPct: 38, weeklyTrend: dry }), NOW).tier, 'NORMAL');
  assert.equal(computePosture(state({ weeklyPct: 85, weeklyTrend: dry }), NOW).tier, 'NORMAL');
  assert.equal(computePosture(state({ weeklyPct: 20, weeklyTrend: dry }), NOW).tier, 'LEAN');
  assert.equal(gateDecision(state({ weeklyPct: 38, weeklyTrend: dry }), { toolName: 'Workflow' }, NOW).decision, 'deny');
  assert.equal(gateDecision(state({ weeklyPct: 38, weeklyTrend: dry }), { toolName: 'Agent' }, NOW).decision, 'allow');
});

test('posture: the worse of the two windows wins', () => {
  const burn = { ratePctPerMin: 3, minutesToReserve: 12, minutesToReset: 200, willRunDryBeforeReset: true };
  assert.equal(computePosture(state({ fiveHourPct: 90, fiveHourBurn: burn, weeklyPct: 90 }), NOW).tier, 'HOLD');
  assert.equal(computePosture(state({ fiveHourPct: 90, weeklyPct: 12 }), NOW).tier, 'HOLD');
});

// ---------- mergeLiveRateLimits ----------

test('merge: a newer statusline sample overrides the OAuth reading (used% → remaining%)', () => {
  const live = { fetchedAt: NOW, fiveHour: { usedPct: 23.5, resetsAt: sec(NOW + min(100)) }, sevenDay: { usedPct: 41.2, resetsAt: sec(NOW + 86400_000) } };
  const s = mergeLiveRateLimits(state({ fiveHourPct: 80, windowsFetchedAt: NOW - min(9) }), live, NOW);
  assert.equal(s.claude.fiveHourPct, 76.5);
  assert.equal(s.claude.weeklyPct, 58.8);
  assert.equal(s.claude.windowsFetchedAt, NOW);
  assert.equal(s.claude.fiveHourResetsAt, sec(NOW + min(100)));
});

test('merge: an older live sample is ignored; a missing one returns the state untouched', () => {
  const st = state({ fiveHourPct: 80, windowsFetchedAt: NOW });
  const older = { fetchedAt: NOW - min(3), fiveHour: { usedPct: 50, resetsAt: sec(NOW + min(100)) } };
  assert.equal(mergeLiveRateLimits(st, older, NOW).claude.fiveHourPct, 80);
  assert.equal(mergeLiveRateLimits(st, null, NOW), st);
});

test('merge: with no prior state a live sample alone yields a usable claude block', () => {
  const live = { fetchedAt: NOW, fiveHour: { usedPct: 10, resetsAt: sec(NOW + min(100)) }, sevenDay: { usedPct: 30, resetsAt: sec(NOW + 86400_000) } };
  const s = mergeLiveRateLimits(null, live, NOW);
  assert.equal(s.claude.fiveHourPct, 90);
  assert.equal(computePosture(s, NOW).tier, 'FULL');
});

// ---------- formatPostureContext ----------

test('context line: one banner line, the tier rule, and the sizing check; short', () => {
  const burn = { ratePctPerMin: 1.6, minutesToReserve: 44, minutesToReset: 180, willRunDryBeforeReset: true };
  const p = computePosture(state({ fiveHourPct: 85, fiveHourBurn: burn, weeklyPct: 34 }), NOW);
  const text = formatPostureContext(p, NOW);
  // The first line is local wall-clock time (added 2026-09-15 — the model kept
  // saying "tonight" at lunchtime because nothing in context carried time of day).
  assert.match(text, /^🕐 .+\(.+\)\n/, 'opens with local time and zone');
  assert.match(text, /^🕐 [^\n]*\n⚡ LEAN/);
  assert.match(text, /5h 85% left/);
  assert.match(text, /1\.6%\/min/);
  assert.match(text, /week 34%/);
  assert.match(text, /no Workflow/i);
  assert.match(text, /trivial|bounded|open/i);           // the sizing check
  assert.ok(text.split('\n').length <= 5, 'stays compact');
  assert.ok(text.length < 600, `too long: ${text.length}`);
});

test('context line: FULL is a single banner line with the sizing check, no restrictions', () => {
  const text = formatPostureContext(computePosture(state(), NOW), NOW);
  assert.match(text, /^🕐 [^\n]*\n⚡ FULL/);
  assert.doesNotMatch(text, /no Workflow|≤ ?2 agents|no agents/i);
});

// ---------- gateDecision follows posture ----------

test('gate: Workflow is allowed only in FULL posture', () => {
  assert.equal(gateDecision(state(), { toolName: 'Workflow' }, NOW).decision, 'allow');
  assert.equal(gateDecision(state({ fiveHourPct: 50 }), { toolName: 'Workflow' }, NOW).decision, 'deny');
  const burn = { ratePctPerMin: 1.6, minutesToReserve: 44, minutesToReset: 180, willRunDryBeforeReset: true };
  const d = gateDecision(state({ fiveHourPct: 85, fiveHourBurn: burn }), { toolName: 'Workflow' }, NOW);
  assert.equal(d.decision, 'deny');
  assert.match(d.reason, /LEAN/);
});

test('gate: Agent is allowed in FULL/NORMAL/LEAN (LEAN carries a cap note) and denied in HOLD', () => {
  assert.equal(gateDecision(state(), { toolName: 'Agent' }, NOW).decision, 'allow');
  const lean = gateDecision(state({ fiveHourPct: 30 }), { toolName: 'Agent' }, NOW);
  assert.equal(lean.decision, 'allow');
  assert.match(lean.reason, /≤ ?2 agents/i);
  const hold = gateDecision(state({ fiveHourPct: 10 }), { toolName: 'Agent' }, NOW);
  assert.equal(hold.decision, 'deny');
  assert.match(hold.reason, /HOLD/);
});

test('gate: a stale reading never denies on its own — it falls to NORMAL, so Workflow is denied but Agent allowed', () => {
  const st = state({ windowsFetchedAt: NOW - min(40) });
  assert.equal(gateDecision(st, { toolName: 'Workflow' }, NOW).decision, 'deny');
  assert.equal(gateDecision(st, { toolName: 'Agent' }, NOW).decision, 'allow');
});

// ---------- model-change trigger: recheck the dial when a new model (or CLI) appears ----------
import { noteModelSighting, formatModelChangeNotice } from '../bin/ai-budget-lib.mjs';

test('model sighting: the first model ever seen becomes the verified baseline, no flag', () => {
  const r = noteModelSighting(null, { modelId: 'claude-fable-5-1', version: '2.1.270' }, NOW);
  assert.equal(r.flag, null);
  assert.equal(r.seen.verified.modelId, 'claude-fable-5-1');
  assert.equal(r.seen.verified.version, '2.1.270');
});

test('model sighting: the same model again changes nothing', () => {
  const seen = { verified: { modelId: 'claude-fable-5-1', version: '2.1.270', at: NOW - min(60) }, last: { modelId: 'claude-fable-5-1', version: '2.1.270' } };
  const r = noteModelSighting(seen, { modelId: 'claude-fable-5-1', version: '2.1.270' }, NOW);
  assert.equal(r.flag, null);
  assert.deepEqual(r.seen.verified, seen.verified);
});

test('model sighting: a new model id raises a model flag naming from → to', () => {
  const seen = { verified: { modelId: 'claude-fable-5-1', version: '2.1.270', at: NOW - min(60) } };
  const r = noteModelSighting(seen, { modelId: 'claude-fable-5-2', version: '2.1.270' }, NOW);
  assert.equal(r.flag.kind, 'model');
  assert.equal(r.flag.from, 'claude-fable-5-1');
  assert.equal(r.flag.to, 'claude-fable-5-2');
  assert.equal(r.seen.verified.modelId, 'claude-fable-5-1', 'the baseline stays until acknowledged');
});

test('model sighting: a new Claude Code version raises a version flag; a minor/patch bump too', () => {
  const seen = { verified: { modelId: 'claude-fable-5-1', version: '2.1.270', at: NOW - min(60) } };
  const r = noteModelSighting(seen, { modelId: 'claude-fable-5-1', version: '2.2.0' }, NOW);
  assert.equal(r.flag.kind, 'version');
  assert.equal(r.flag.to, '2.2.0');
});

test('model sighting: an existing flag keeps its original `from` when the model changes again', () => {
  const seen = { verified: { modelId: 'claude-fable-5-1', version: '2.1.270', at: NOW - min(60) }, flag: { kind: 'model', from: 'claude-fable-5-1', to: 'claude-fable-5-2', at: NOW - min(30) } };
  const r = noteModelSighting(seen, { modelId: 'claude-fable-5-3', version: '2.1.270' }, NOW);
  assert.equal(r.flag.from, 'claude-fable-5-1');
  assert.equal(r.flag.to, 'claude-fable-5-3');
});

test('model sighting: a model change arriving while a VERSION flag is open names the MODEL it came from', () => {
  // 2026-09-23: model-seen.json read `from: "2.1.275", to: "claude-opus-5-5[1m]"`. A version
  // flag (2.1.275 → newer) was open when Opus 5.5 first appeared, the flag was promoted to
  // kind 'model', and `from` was inherited from the version flag — so the banner told the
  // reader a CLI version had turned into a model. `from` must follow the flag's kind.
  const seen = {
    verified: { modelId: 'claude-fable-5-1', version: '2.1.275', at: NOW - min(240), also: ['claude-opus-5[1m]'] },
    flag: { kind: 'version', from: '2.1.275', to: '2.1.276', at: NOW - min(120) },
  };
  const r = noteModelSighting(seen, { modelId: 'claude-opus-5-5[1m]', version: '2.1.280' }, NOW);
  assert.equal(r.flag.kind, 'model');
  assert.equal(r.flag.from, 'claude-fable-5-1', 'a model flag names the verified MODEL, never a version');
  assert.equal(r.flag.to, 'claude-opus-5-5[1m]');
  assert.match(formatModelChangeNotice(r.flag), /claude-fable-5-1 → claude-opus-5-5\[1m\]/);
});

test('model sighting: a context-window suffix is the same model — [1m] ↔ bare never flags; a new base does', () => {
  // 2026-09-13's whole recheck was triggered by claude-opus-5 → claude-opus-5[1m]. The docs
  // (model-config, 2026-09-23): Opus 4.7+ run 1M on every plan with no pricing premium, so
  // nothing on the checklist depends on the suffix.
  const seen = { verified: { modelId: 'claude-opus-5-5[1m]', version: '2.1.280', at: NOW - min(60), also: ['claude-fable-5-1'] } };
  assert.equal(noteModelSighting(seen, { modelId: 'claude-opus-5-5', version: '2.1.280' }, NOW).flag, null);
  const bare = { verified: { modelId: 'claude-opus-5-5', version: '2.1.280', at: NOW - min(60) } };
  assert.equal(noteModelSighting(bare, { modelId: 'claude-opus-5-5[1m]', version: '2.1.280' }, NOW).flag, null);
  assert.equal(noteModelSighting(seen, { modelId: 'claude-opus-5-6[1m]', version: '2.1.280' }, NOW).flag?.kind, 'model');
});

test('model sighting: switching between two ALREADY-verified models is not a change (opus[1m] ↔ fable)', () => {
  const seen = { verified: { modelId: 'claude-fable-5-1', version: '2.1.270', at: NOW - min(60), also: ['claude-opus-5'] } };
  const r = noteModelSighting(seen, { modelId: 'claude-opus-5', version: '2.1.270' }, NOW);
  assert.equal(r.flag, null);
});

test('model sighting: missing fields never raise a flag', () => {
  const seen = { verified: { modelId: 'claude-fable-5-1', version: '2.1.270', at: NOW } };
  assert.equal(noteModelSighting(seen, { modelId: null, version: null }, NOW).flag, null);
  assert.equal(noteModelSighting(seen, {}, NOW).flag, null);
});

test('notice: an open flag becomes one line in the banner naming the skill and the ack command', () => {
  const text = formatModelChangeNotice({ kind: 'model', from: 'claude-fable-5-1', to: 'claude-fable-5-2', at: NOW });
  assert.match(text, /claude-fable-5-1 → claude-fable-5-2/);
  assert.match(text, /budget-dial-recheck/);
  assert.match(text, /model-ack/);
  assert.equal(formatModelChangeNotice(null), '');
});

test('model sighting: a LOWER version than the baseline is a stale running process, not a new release — no flag', () => {
  // 2026-09-13: the baseline was set to the on-disk 2.1.270 while the live session still
  // reported 2.1.269; the bar nagged "2.1.270 → 2.1.269" for a version that was not new.
  const seen = { verified: { modelId: 'claude-fable-5-1', version: '2.1.270', at: NOW - min(60) } };
  assert.equal(noteModelSighting(seen, { modelId: 'claude-fable-5-1', version: '2.1.269' }, NOW).flag, null);
  assert.equal(noteModelSighting(seen, { modelId: 'claude-fable-5-1', version: '2.1.271' }, NOW).flag?.kind, 'version');
  assert.equal(noteModelSighting(seen, { modelId: 'claude-fable-5-1', version: '2.1.270+abc' }, NOW).flag, null, 'build metadata ignored');
});

test('local time is stated every prompt, with the zone', () => {
  // Added after a session where the model said "tonight" repeatedly, having read UTC log
  // stamps (…T01:12Z) as local wall-clock time.
  // The DATE was always in the system prompt; the TIME OF DAY was in nothing.
  const text = formatPostureContext(computePosture(state(), NOW), NOW);
  const first = text.split('\n')[0];
  assert.match(first, /^🕐 /, 'time is the first thing seen');
  assert.match(first, /\d{1,2}:\d{2}\s?(am|pm)/i, 'carries a wall-clock time, not just a date');
  assert.match(first, /\([A-Za-z]+\/[A-Za-z_]+\)/, 'names the IANA zone so travel is visible');
});

// ---------- the weekly window must be time-aware, not a bare percentage ----------
//
// A user observed that the agents kept warning they were out of tokens while the weekly
// budget had fallen only from 8% to 7% in an hour.
//
// The user was right, and the cause was structural. The 5h branch has a burn term
// (projectFiveHourBurn → willRunDryBeforeReset); the weekly branch had only a
// percentage floor plus resetsSoon(), and resetsSoon is a FLAT 90 minutes shared
// by both windows. 90 min is 30% of a 5h window and 0.9% of a weekly one, so the
// weekly escape hatch effectively never opened. At 7% weekly with the reset 5h
// away and ~1%/hour burning, the dial said HOLD while the arithmetic said the
// remainder could not be spent — and unspent budget at reset is simply lost.

const wkState = (over, nowMs = NOW) => state({ fiveHourPct: 93, ...over }, nowMs);

test('weekly: cannot spend the remainder before reset → weekly stops binding', () => {
  const p = computePosture(wkState({
    weeklyPct: 7,
    weeklyResetsAt: sec(NOW + min(308)),
    // 0.017%/min → ~5.2% over the 308 minutes left, against 7% remaining.
    weeklyBurn: { ratePctPerMin: 0.017, minutesToEmpty: 412, minutesToReset: 308, willRunDryBeforeReset: false },
  }), NOW);
  assert.notEqual(p.tier, 'HOLD');
});

test('weekly: still binding when the burn WOULD exhaust it before reset', () => {
  const p = computePosture(wkState({
    weeklyPct: 7,
    weeklyResetsAt: sec(NOW + min(308)),
    weeklyBurn: { ratePctPerMin: 0.05, minutesToEmpty: 140, minutesToReset: 308, willRunDryBeforeReset: true },
  }), NOW);
  assert.equal(p.tier, 'HOLD');
});

test('weekly: a reset DAYS away is outside the credible horizon — stays binding', () => {
  const p = computePosture(wkState({
    weeklyPct: 7,
    weeklyResetsAt: sec(NOW + 4 * 86400_000),
    weeklyBurn: { ratePctPerMin: 0.001, minutesToEmpty: 7000, minutesToReset: 5760, willRunDryBeforeReset: false },
  }), NOW);
  assert.equal(p.tier, 'HOLD', 'a 3h slope extrapolated over days is not evidence');
});

test('weekly: no burn data → stays conservative', () => {
  const p = computePosture(wkState({
    weeklyPct: 7, weeklyResetsAt: sec(NOW + min(308)), weeklyBurn: null,
  }), NOW);
  assert.equal(p.tier, 'HOLD');
});

test('weekly sampler records the weekly percentage alongside the 5h one', () => {
  const h = recordFiveHourSample([], { t: NOW, fh: 93, wk: 7 }, NOW);
  assert.equal(h[0].wk, 7, 'without a wk series no weekly burn can ever be computed');
});

test('weekly burn survives the live merge into posture state (the wiring, not just the maths)', () => {
  const merged = mergeLiveRateLimits(state({}, NOW), {
    fetchedAt: NOW + 1,
    fiveHour: { usedPct: 7, resetsAt: sec(NOW + min(198)) },
    sevenDay: { usedPct: 93, resetsAt: sec(NOW + min(308)) },
    sevenDayBurn: { ratePctPerMin: 0.017, minutesToEmpty: 412, minutesToReset: 308, willRunDryBeforeReset: false },
  }, NOW);
  assert.equal(merged.claude.weeklyBurn.ratePctPerMin, 0.017);
  assert.notEqual(computePosture(merged, NOW).tier, 'HOLD', 'the real shape of 2026-09-15 17:52');
});

test('weekly: a FLAT series bounds the rate rather than reading as no-data', () => {
  // The weekly figure moves ~1 point an hour, so across a 45-min lookback it often
  // does not move at all. Treating that as "no data" would leave the fix inert in
  // exactly the case it exists for. Not moving is itself evidence: the true rate is
  // below one resolution step per observed span. Use that UPPER bound, so we only
  // relax when even the fastest rate consistent with the observation cannot spend it.
  const hist = [];
  for (let i = 0; i <= 45; i += 5) hist.push({ t: NOW - min(45 - i), fh: 93, wk: 7 });
  const p = projectWeeklyBurn(hist, 7, sec(NOW + min(308)), NOW);
  assert.ok(p.ratePctPerMin > 0, 'a flat series must still yield a bounded rate');
  assert.ok(p.ratePctPerMin <= 1 / 45 + 1e-9, 'bound is one step per observed span');
  assert.equal(p.willRunDryBeforeReset, false, '6.8% at the bound < 7% remaining');
});

test('weekly: a flat series over a SHORT span stays no-data (bound too loose to mean anything)', () => {
  const hist = [{ t: NOW - min(6), fh: 93, wk: 7 }, { t: NOW - min(3), fh: 93, wk: 7 }, { t: NOW, fh: 93, wk: 7 }];
  const p = projectWeeklyBurn(hist, 7, sec(NOW + min(308)), NOW);
  assert.equal(p.willRunDryBeforeReset, true, 'a 6-min flat span bounds the rate at 0.17%/min — useless');
});

// ── weekly pace (2026-09-23) ────────────────────────────────────────────────
// A 3-hour slope extrapolated across a week called a normal morning "trending dry":
// 10% used nine hours after the reset read as empty by Thursday. The pace test
// spreads what has been used over at least one full day before projecting it.
import { weeklyPaceRunsDry } from '../bin/ai-budget-lib.mjs';
const HOUR = 3_600_000;

test('pace: 10% used nine hours into the week is not dry (the 2026-09-23 false alarm)', () => {
  const reset = sec(NOW + 159 * HOUR);
  assert.equal(weeklyPaceRunsDry(90, reset, NOW), false);
});

test('pace: 40% used in the first day with six days left is dry', () => {
  assert.equal(weeklyPaceRunsDry(60, sec(NOW + 144 * HOUR), NOW), true);
});

test('pace: 80% used over six days with one day left is not dry', () => {
  assert.equal(weeklyPaceRunsDry(20, sec(NOW + 24 * HOUR), NOW), false);
});

test('pace: 90% used over five days with two days left is dry', () => {
  assert.equal(weeklyPaceRunsDry(10, sec(NOW + 48 * HOUR), NOW), true);
});

test('pace: unknown reset or unknown remaining never claims dry', () => {
  assert.equal(weeklyPaceRunsDry(50, null, NOW), false);
  assert.equal(weeklyPaceRunsDry(null, sec(NOW + 48 * HOUR), NOW), false);
});

// ---------- owner ultracode opt-in (2026-10-01) ----------
import { promptRequestsUltracode, ultracodeOptInActive } from '../bin/ai-budget-lib.mjs';

test('opt-in: only a prompt that asks for ultracode counts', () => {
  assert.equal(promptRequestsUltracode('ultracode: audit the flag queue'), true);
  assert.equal(promptRequestsUltracode('use Ultracode for this'), true);
  assert.equal(promptRequestsUltracode('fix the typo'), false);
  assert.equal(promptRequestsUltracode('no ultracode please'), false);
  assert.equal(promptRequestsUltracode('turn ultracode off'), false);
  assert.equal(promptRequestsUltracode("don't use ultracode"), false);
});

test('opt-in: the marker is per session and per turn, and expires', () => {
  const marker = { sessionId: 's1', at: NOW - min(10) };
  assert.equal(ultracodeOptInActive(marker, 's1', NOW), true);
  assert.equal(ultracodeOptInActive(marker, 's2', NOW), false);
  assert.equal(ultracodeOptInActive({ sessionId: 's1', at: NOW - min(200) }, 's1', NOW), false);
  assert.equal(ultracodeOptInActive(null, 's1', NOW), false);
});

test('opt-in: a small workflow passes NORMAL only while the 5h window is healthy', () => {
  // The owner, 2026-10-01: "the bigger issue is ultracode blowing through the 5h window."
  const dry = { slope: -1e-7, projectedEmptyAt: NOW + 86400_000, willRunDryBeforeReset: true };
  const weekBound = state({ fiveHourPct: 90, weeklyPct: 38, weeklyTrend: dry });
  const ok = gateDecision(weekBound, { toolName: 'Workflow', ownerUltracode: true }, NOW);
  assert.equal(ok.decision, 'allow');
  assert.match(ok.reason, /≤5 agents/);
  // Without the opt-in the same state still refuses.
  assert.equal(gateDecision(weekBound, { toolName: 'Workflow' }, NOW).decision, 'deny');
  // NORMAL because the 5h window itself is down: the opt-in does not override it.
  assert.equal(gateDecision(state({ fiveHourPct: 60, weeklyPct: 38, weeklyTrend: dry }),
    { toolName: 'Workflow', ownerUltracode: true }, NOW).decision, 'deny');
  // A 5h burn already projected to run dry before the reset: refuse.
  const burn = { ratePctPerMin: 0.5, minutesToReserve: 150, minutesToReset: 180, willRunDryBeforeReset: true };
  assert.equal(gateDecision(state({ fiveHourPct: 90, fiveHourBurn: burn }),
    { toolName: 'Workflow', ownerUltracode: true }, NOW).decision, 'deny');
  // LEAN and HOLD never open.
  assert.equal(gateDecision(state({ fiveHourPct: 90, weeklyPct: 18 }),
    { toolName: 'Workflow', ownerUltracode: true }, NOW).decision, 'deny');
});
