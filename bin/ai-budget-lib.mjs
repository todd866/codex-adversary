import { readdirSync, statSync, existsSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';

// Deep-find the first object that looks like a codex rate_limits dict.
function findRateLimits(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.rate_limits && typeof obj.rate_limits === 'object') return obj.rate_limits;
  if (obj.primary && obj.secondary) return obj; // already the dict
  for (const v of Object.values(obj)) {
    const found = findRateLimits(v);
    if (found) return found;
  }
  return null;
}

function windowRemaining(win, nowEpoch) {
  if (!win || typeof win.used_percent !== 'number') return null;
  if (typeof win.resets_at === 'number' && win.resets_at > 0 && win.resets_at <= nowEpoch) return null; // reset elapsed
  return Math.round(100 - win.used_percent);
}

// Codex names windows by duration, not by slot: a weekly-only allowance arrives as
// `primary` with window_minutes 10080 and no `secondary` (seen 2026-09-04..07), so slot
// position alone would file the weekly window under "5h". Classify by window_minutes and
// fall back to slot order only when the duration is missing.
function rateLimitsToWindows(rl, nowEpoch) {
  const slots = [rl.primary, rl.secondary].filter((w) => w && typeof w === 'object');
  let fiveHour = null, weekly = null;
  for (const w of slots) {
    const mins = typeof w.window_minutes === 'number' ? w.window_minutes : null;
    if (mins === 10080 || (mins !== null && mins > 300 && !weekly)) { if (!weekly) weekly = w; }
    else if (mins === 300 || mins === null) { if (!fiveHour) fiveHour = w; else if (!weekly) weekly = w; }
    else if (!fiveHour) fiveHour = w;
  }
  const reset = (w) => w && typeof w.resets_at === 'number' && w.resets_at > nowEpoch ? w.resets_at : null;
  const weeklyResetsAt = reset(weekly);
  return {
    fiveHourPct: windowRemaining(fiveHour, nowEpoch),
    weeklyPct: windowRemaining(weekly, nowEpoch),
    fiveHourResetsAt: reset(fiveHour),
    weeklyResetsAt,
    resetsAt: weeklyResetsAt,   // back-compat alias
  };
}

/**
 * The newest LISTED Astra in Codex's model cache (~/.codex/models_cache.json), or null.
 * The review model is a moving target (6 Astra now, 6.1 soon), so both codex-adversary.sh
 * and the liveness probe resolve it at run time instead of pinning a slug. Hidden
 * (`visibility != "list"`) models are ignored; versions compare numerically (6.10 > 6.9).
 */
export function newestAstraFromCache(cache) {
  const models = Array.isArray(cache) ? cache : cache?.models;
  let best = null;
  for (const m of models ?? []) {
    if (!m || m.visibility !== 'list') continue;
    const g = /^gpt-(\d+(?:\.\d+)*)-astra$/.exec(String(m.slug ?? ''));
    if (!g) continue;
    const v = g[1].split('.').map(Number);
    const newer = !best || (() => {
      for (let i = 0; i < Math.max(v.length, best.v.length); i++) {
        const a = v[i] ?? 0, b = best.v[i] ?? 0;
        if (a !== b) return a > b;
      }
      return false;
    })();
    if (newer) best = { v, slug: m.slug };
  }
  return best ? best.slug : null;
}

export function parseCodexRateLimits(lines, nowEpoch) {
  let rl = null;
  for (const line of lines) {           // last line that carries rate_limits wins
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const found = findRateLimits(obj);
    if (found) rl = found;
  }
  if (!rl) return null;
  return rateLimitsToWindows(rl, nowEpoch);
}

// Cheap pre-filter so callers can skip JSON.parse on the overwhelming majority of
// session lines. Mirrors findRateLimits' two accepted shapes: a wrapper carrying
// `rate_limits`, or the bare dict with `primary`/`secondary`.
export function looksLikeRateLimitLine(line) {
  return line.includes('rate_limits')
    || (line.includes('"primary"') && line.includes('"secondary"'));
}

// Summarise Codex's rate-limit telemetry. This function DOES NOT tell you whether a call will
// be served, and no arrangement of this data can. Read that sentence again before "improving" it.
//
// What the logs actually contain, measured 2026-07-10:
//   * `timestamp` is when the line was WRITTEN, not when the reading was taken. A resumed or
//     forked session replays historical snapshots with fresh timestamps — five instances of
//     five different windows, written within 5ms. Ordering by it is a coin-flip.
//   * `limit_id` separates the general quota (`codex`) from per-model quotas
//     (`codex_bengalfox` = GPT-5.3-Codex-Spark), which sit at ~0% used and are unrelated.
//   * `plan_type` is NOT an account or an identity. The SAME client emits both values,
//     interleaved: over six hours, Codex Desktop produced ~4.7k `pro` events and ~4.8k
//     `prolite` events, and `codex_exec` produced both too. Filtering on the plan in the
//     CLI's id_token is arbitrary — and that token had already expired.
//   * Several window instances are live at once, with different `used_percent`. One session
//     alternated between a window at `used=41` and one at `used=11`, request by request.
//
// And the fact that kills every point estimate: **`used_percent = 100` does not mean refused.**
// While the general `codex`/`pro` window read 100% used, Codex Desktop served 4,561 model
// requests in 15 minutes on `gpt-5.6-sol`, with zero `rate_limit_reached_type` set — at the same
// time as a fresh `codex exec` on the same model was refused with "You've hit your usage limit".
//
// Three selection rules were tried and all were wrong: newest-file, newest-event, and
// "the binding (most-used) window". The third was fitted to a single observed refusal and
// "validated" against it. Do not add a fourth.
//
// So this reports the RANGE across live windows rather than inventing a governing one, and the
// callers treat it as advisory. The only reliable check that Codex will serve you is to make a
// cheap call with the model you intend to run and see whether it comes back.
export function summariseCodexRateLimits(lines, nowEpoch, opts = {}) {
  const { limitId = 'codex' } = opts;

  const pool = [];
  for (const line of lines) {
    if (!looksLikeRateLimitLine(line)) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const rl = findRateLimits(obj);
    if (!rl) continue;
    // Per-model quotas answer a different question; everything else counts, whatever its plan.
    if (limitId && typeof rl.limit_id === 'string' && rl.limit_id !== limitId) continue;
    pool.push(rl);
  }
  if (!pool.length) return null;

  // Collect every live (unexpired) instance of one window. Report the spread, not a winner.
  const spread = (key) => {
    let min = null, max = null, minReset = null, n = 0;
    for (const rl of pool) {
      const win = rl[key];
      if (!win || typeof win.used_percent !== 'number') continue;
      if (typeof win.resets_at === 'number' && win.resets_at > 0 && win.resets_at <= nowEpoch) continue;
      const rem = Math.round(100 - win.used_percent);
      n++;
      if (min === null || rem < min) { min = rem; minReset = win.resets_at ?? null; }
      if (max === null || rem > max) max = rem;
    }
    return n ? { min, max, resetsAt: minReset } : null;
  };

  const p = spread('primary');
  const s = spread('secondary');
  if (!p && !s) return null;

  return {
    // `fiveHourPct` / `weeklyPct` keep the strictest reading so nothing downstream reads high.
    fiveHourPct: p ? p.min : null,
    fiveHourPctMax: p ? p.max : null,
    weeklyPct: s ? s.min : null,
    weeklyPctMax: s ? s.max : null,
    fiveHourResetsAt: p ? p.resetsAt : null,
    weeklyResetsAt: s ? s.resetsAt : null,
    resetsAt: s ? s.resetsAt : null,   // back-compat alias
  };
}

export function sumClaudeTranscriptTokens(lines, nowMs) {
  const dayMs = 86400000;
  const todayUTC = new Date(nowMs).toISOString().slice(0, 10);
  const sevenDayFloor = nowMs - 7 * dayMs;
  let todayUncached = 0, today = 0, sevenDayUncached = 0, sevenDay = 0, linesSeen = 0;
  for (const line of lines) {
    linesSeen++;
    if (!line.includes('"usage"')) continue;           // cheap pre-filter
    let obj; try { obj = JSON.parse(line); } catch { continue; }
    const u = obj?.message?.usage ?? obj?.usage;
    const ts = obj?.timestamp;
    if (!u || !ts) continue;
    const t = Date.parse(ts);
    if (Number.isNaN(t)) continue;
    const uncached = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
    const full = uncached + (u.cache_read_input_tokens || 0);
    if (t >= sevenDayFloor) { sevenDayUncached += uncached; sevenDay += full; }
    if (ts.slice(0, 10) === todayUTC) { todayUncached += uncached; today += full; }
  }
  return { todayUncached, today, sevenDayUncached, sevenDay, linesSeen };
}

function pctRemaining(win) {
  if (!win || win.utilization == null) return null;
  const u = Number(win.utilization);
  if (Number.isNaN(u)) return null;
  // Anthropic reports utilization in PERCENT: 1 means 1%, never "fully used". The old
  // fraction-or-percent guess read the first 1% of a fresh week as 0% left (2026-09-07).
  const usedPct = Math.min(100, Math.max(0, u));
  return Math.round(100 - usedPct);
}

function toEpoch(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

export function parseClaudeUsageWindows(usage, nowEpoch) {
  const fh = usage?.five_hour, wk = usage?.seven_day;
  const reset = (w) => { const e = toEpoch(w?.resets_at); return e !== null && e > nowEpoch ? e : null; };
  const fiveHourResetsAt = reset(fh);
  const weeklyResetsAt = reset(wk);
  return {
    fiveHourPct: pctRemaining(fh),
    weeklyPct: pctRemaining(wk),
    fiveHourResetsAt,
    weeklyResetsAt,
    resetsAt: weeklyResetsAt,   // back-compat alias
  };
}

const fmtTok = (n) => n == null ? 'n/a'
  : n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'
  : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n);
const pct = (p) => p == null ? 'n/a' : p + '%';
// A window percentage is REMAINING, never spent — always render it as "N% left"
// so it can't be confused with the "used X tokens" column beside it.
const pctLeft = (p) => p == null ? 'n/a' : `${p}% left`;

function ageStr(generatedAt, nowMs) {
  const t = Date.parse(generatedAt);
  if (Number.isNaN(t)) return { mins: Infinity, label: 'unknown age' };
  const mins = (nowMs - t) / 60000;
  const label = mins < 1.5 ? `as of ${Math.round(mins * 60)}s ago` : `as of ${Math.round(mins)}m ago`;
  return { mins, label };
}

const allPcts = (p) => p ? [p.fiveHourPct, p.weeklyPct].filter((x) => typeof x === 'number') : [];
export function lowestPct(state) {
  const xs = [...allPcts(state?.claude), ...allPcts(state?.codex)];
  return xs.length ? Math.min(...xs) : null;
}

// Codex reports several live windows that disagree, so a single number would be a fiction.
// Render the spread when they differ: "5h 0-71% left". A reader who sees a range knows not to
// treat it as a gate; a reader who sees "0%" concludes Codex is down, and is wrong.
function windowStr(min, max) {
  if (min == null) return pctLeft(min);
  if (max == null || max === min) return pctLeft(min);
  return `${min}-${max}% left`;
}

function providerLine(name, p, weeklyCritical = false, nowMs = Date.now()) {
  if (!p) return `${name.padEnd(6)} n/a`;
  const mark = weeklyCritical ? ' ⚠' : '';
  const used = (p.spentToday == null && p.spent7d == null)
    ? 'used n/a'
    : `used ${fmtTok(p.spentToday)} today / ${fmtTok(p.spent7d)} 7d`;
  const week = windowStr(p.weeklyPct, p.weeklyPctMax);
  // For Codex the 5h `used_percent` is not evidence about servability (it read 100% while
  // Sol was being served), so the probe result takes that slot. Claude's window is real.
  const first = p.probe ? formatCodexProbe(p.probe, nowMs)
                        : `5h ${windowStr(p.fiveHourPct, p.fiveHourPctMax)}`;
  return `${name.padEnd(6)} ${first} · week ${week}${mark} · ${used}`;
}

export function formatSnapshot(state, nowMs) {
  const { mins, label } = ageStr(state?.generatedAt, nowMs);
  const stale = mins > 15 ? ' ⚠ stale — service may be down' : '';
  const c = state?.claude, x = state?.codex;
  // A critically-low *weekly* window (the constraining one) is marked inline so
  // the eye lands on the exact problem. 5h-low is "use it or lose it", not a
  // problem, so it never gets the ⚠.
  const claudeCritical = weeklyIsConstraining(c, nowMs);
  const codexCritical = weeklyIsConstraining(x, nowMs);
  const lines = [
    providerLine('Claude', c, claudeCritical, nowMs),
    providerLine('Codex', x, codexCritical, nowMs),
  ];
  // Cursor has no window telemetry; its line answers a different question — is the
  // separately-pooled allowance being used at all, and did its last call succeed?
  const cu = state?.cursor;
  if (cu) {
    const cursorAge = ageStr(cu.lastTs, nowMs).label;
    lines.push(`Cursor ${cu.calls7} call${cu.calls7 === 1 ? '' : 's'} 7d`
      + (cu.failed7 ? ` (${cu.failed7} FAILED)` : '')
      + ` · ${Math.round((cu.inputTokens7 ?? 0) / 1000)}k in / ${Math.round((cu.outputTokens7 ?? 0) / 1000)}k out`
      + ` · last ${cu.lastLabel} [${cu.lastModel}] ${cu.lastOk ? 'ok' : 'FAILED'} (${cursorAge})`);
  }
  lines.push(`(${label}${stale})`);

  // (a) 5h note. Below the Workflow floor this is a stop, not "spend freely":
  // a fan-out started at 0% dies mid-flight (2026-09-10). Use-it-or-lose-it
  // only applies when the window is low-but-usable, or about to roll over.
  const fiveHourPct = c?.fiveHourPct ?? null;
  if (fiveHourPct != null && fiveHourPct < WATCH_PCT) {
    const resetNote = fiveHourResetNote(c?.fiveHourResetsAt, nowMs);
    const fiveHourResetsSoon = c?.fiveHourResetsAt != null
      && (c.fiveHourResetsAt * 1000 - nowMs) < FIVE_HOUR_RESET_GRACE_MIN * 60000;
    // 2026-09-13: "spend freely" is true only when the window is about to roll over. A low
    // window with hours to run is LEAN — the ⚡ posture line beneath says what that means.
    if (fiveHourResetsSoon) {
      lines.push(`↻ 5h window low (${fiveHourPct}%)${resetNote} — doesn't bank, spend freely on single-agent work`);
    } else if (fiveHourPct <= RESERVE_PCT) {
      lines.push(`⛔ 5h window ${fiveHourPct}% left${resetNote} — at the ${RESERVE_PCT}% reserve: no Agent or Workflow calls; wait for the reset.`);
    } else {
      lines.push(`↓ 5h window low (${fiveHourPct}%)${resetNote} — posture sets the pace (⚡ line below); no Workflow fan-out.`);
    }
  }

  // (b) THE ACTIONABLE VERDICT — when Claude's weekly is the constraint, name it,
  // its remaining headroom, the trend, AND where to offload. This is the
  // conclusion (don't make the reader infer it from raw numbers, which is exactly
  // how 9%-remaining got misread as 9%-spent on 2026-06-27).
  if (claudeCritical) {
    const trendSuffix = (c.weeklyPct < WATCH_PCT && c?.weeklyTrend?.willRunDryBeforeReset)
      ? ', on track to run dry before reset' : '';
    lines.push(`⚠ Claude is the constraint — ${c.weeklyPct}% week left${trendSuffix}. ${routingAdvice(x?.weeklyPct, x?.probe)}`);
  } else if (c?.weeklyTrend?.willRunDryBeforeReset) {
    // trending dry but not yet critical — the soft heads-up
    lines.push('weekly trending down — on track to run dry before reset');
  }

  return lines.join('\n');
}

const RESET_SOON_MIN = 90;       // minutes (already existed)
const FLOOR_PCT = 12;             // "approaching 10%" critical floor
const WATCH_PCT = 30;             // below this + trending dry → critical warn
const CODEX_HEALTHY_PCT = 50;     // ≥ this weekly → safe to offload heavy work to
const TREND_LOOKBACK_MIN = 180;   // prune history older than this
const TREND_MIN_SPAN_MIN = 20;    // need at least this span of usable points

function resetsSoon(resetEpoch, nowMs) {
  if (resetEpoch == null) return false;
  return (resetEpoch * 1000 - nowMs) < RESET_SOON_MIN * 60000;
}

/**
 * weeklyIsConstraining — single source of truth for "is this provider's WEEKLY
 * window the bottleneck right now?". A window is constraining when it is low
 * enough to matter AND not about to reset the problem away:
 *   - weeklyPct < FLOOR_PCT (hard floor, ~10%), OR
 *   - weeklyPct < WATCH_PCT AND its trend projects running dry before reset,
 *   - and in BOTH cases the weekly window is NOT resetting soon.
 * Pure, null-safe, never throws. Shared by formatSnapshot (glance) and
 * formatIfBelow (pre-big-op gate) so the two never disagree about what's critical.
 */
export function weeklyIsConstraining(p, nowMs) {
  try {
    if (!p || p.weeklyPct == null) return false;
    if (resetsSoon(p.weeklyResetsAt, nowMs)) return false;
    if (p.weeklyPct < FLOOR_PCT) return true;
    if (p.weeklyPct < WATCH_PCT && p?.weeklyTrend?.willRunDryBeforeReset === true) return true;
    return false;
  } catch { return false; }
}

// --- Codex liveness probe -------------------------------------------------------
// `rate_limits` cannot tell you whether a call will be served (see summariseCodexRateLimits).
// A call can. These are the pure parts; the exec lives in ai-budget.mjs.

export const PROBE_INTERVAL_MS = 10 * 60_000;   // refresh runs every 60s; probing is not free
const PROBE_BACKOFF_MS = 6 * 3600_000;          // refusing with no parseable retry date: don't hammer

// Codex's refusal names the wall-clock time it will serve again:
//   "You've hit your usage limit. ... try again at 1:19 PM."
// That is a far better reset signal than any `resets_at` in the logs, because the server
// computed it. Returns epoch ms of the NEXT occurrence of that clock time, or null.
export function parseCodexRetryAt(text, nowMs) {
  if (typeof text !== 'string') return null;
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  // Codex weekly refusals name a calendar datetime (measured 2026-09-10):
  //   "try again at Sep 17th, 2026 12:17 PM."
  // Clock-only "try again at 1:19 PM" is the 5h form. Try the calendar form first
  // so "12:17 PM" inside a dated string is not treated as later today.
  const cal = clean.match(
    /try again at\s+([A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\s+\d{1,2}:\d{2}\s*[AaPp][Mm])/
  );
  if (cal) {
    const normalised = cal[1].replace(/(\d+)(?:st|nd|rd|th)/, '$1');
    const at = Date.parse(normalised);
    if (!Number.isNaN(at)) return at;
  }
  const rest = clean.match(/try again at\s+(.+?)(?:\.|$)/i);
  if (rest) {
    const normalised = rest[1].replace(/(\d+)(?:st|nd|rd|th)/g, '$1').trim();
    if (/[A-Za-z]/.test(normalised)) {
      const at = Date.parse(normalised);
      if (!Number.isNaN(at)) return at;
    }
  }
  const m = clean.match(/try again at\s+(\d{1,2}):(\d{2})\s*([AaPp][Mm])?/);
  if (!m) return null;
  let hour = Number(m[1]);
  const min = Number(m[2]);
  const mer = m[3]?.toLowerCase();
  if (hour > 23 || min > 59) return null;
  if (mer === 'pm' && hour !== 12) hour += 12;
  if (mer === 'am' && hour === 12) hour = 0;
  const d = new Date(nowMs);
  d.setHours(hour, min, 0, 0);
  let at = d.getTime();
  if (at <= nowMs) at += 24 * 3600_000;   // already past today -> tomorrow
  return at;
}

// Probe only when we would learn something. A refusal that named a retry time is believed
// until that time passes — re-probing before then only burns a request to be told the same.
export const USAGE_BACKOFF_MS = 5 * 60_000;

export function parseRetryAfterHeader(value, nowMs) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return nowMs + n * 1000;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

export function usageRetryAtFromResponse(status, retryAfterHeader, nowMs) {
  if (status !== 429) return null;
  return parseRetryAfterHeader(retryAfterHeader, nowMs) ?? nowMs + USAGE_BACKOFF_MS;
}

export function shouldFetchClaudeUsage(state, nowMs) {
  const retryAt = state?.claude?.usageRetryAt;
  if (typeof retryAt === 'number' && nowMs < retryAt) return false;
  return true;
}

export function shouldProbeCodex(probe, nowMs, intervalMs = PROBE_INTERVAL_MS) {
  if (!probe || typeof probe.at !== 'number') return true;
  if (probe.status === 'refusing') {
    if (typeof probe.retryAt === 'number') return nowMs >= probe.retryAt;
    return nowMs - probe.at >= PROBE_BACKOFF_MS;
  }
  return nowMs - probe.at >= intervalMs;   // 'serving' or 'unknown'
}

// One short phrase for the glance. `unknown` must never read like a refusal: a timeout or a
// missing binary is not evidence about quota, and an agent that stands down on it is wrong.
export function formatCodexProbe(probe, nowMs) {
  if (!probe || typeof probe.at !== 'number') return 'probe n/a';
  const mins = Math.round((nowMs - probe.at) / 60000);
  const age = mins < 1 ? 'just now' : `${mins}m ago`;
  const model = probe.model ? probe.model.replace(/^gpt-/, '') : 'codex';
  if (probe.status === 'serving') return `${model} serving ✓ (${age})`;
  if (probe.status === 'refusing') {
    if (typeof probe.retryAt === 'number') {
      const t = new Date(probe.retryAt);
      const hh = String(t.getHours()).padStart(2, '0'), mm = String(t.getMinutes()).padStart(2, '0');
      const sameDay = t.toDateString() === new Date(nowMs).toDateString();
      if (sameDay) return `${model} REFUSED — retry ${hh}:${mm}`;
      const mon = t.toLocaleString('en-US', { month: 'short' });
      return `${model} REFUSED — retry ${t.getDate()} ${mon} ${hh}:${mm}`;
    }
    return `${model} REFUSED (${age})`;
  }
  return `probe unknown (${age})`;
}

/**
 * routingAdvice — the single offload sentence, shared by glance + gate so the
 * advice never drifts. If Codex has healthy weekly headroom, name the number and
 * say route there; otherwise advise frugality (there's nowhere to offload).
 *
 * A refusing probe vetoes the offload outright: weekly headroom is irrelevant if the
 * next turn will not be admitted. `unknown` does NOT veto — see formatCodexProbe.
 */
export function routingAdvice(codexWeeklyPct, codexProbe = null) {
  if (codexProbe?.status === 'refusing') {
    return 'Codex is refusing new turns right now — keep the work here.';
  }
  return (codexWeeklyPct != null && codexWeeklyPct >= CODEX_HEALTHY_PCT)
    ? `Codex has ${codexWeeklyPct}% left — route heavy/parallel work there.`
    : 'Be deliberate before any big token spend; consider lower effort / batching.';
}

/**
 * Does the week's PACE so far run it dry before the reset?
 *
 * The slope helper below extrapolates a 3-hour least-squares line across days, so
 * one busy morning reads as an empty week: on 2026-09-23 it flagged 10% used nine
 * hours after the reset, which is about 10% a day against 16% a day sustainable.
 * Here the share used so far is spread over the elapsed part of the week, never
 * less than one full day, and projected to the reset. Pure, never throws.
 */
export function weeklyPaceRunsDry(weeklyLeftPct, weeklyResetEpoch, nowMs, windowDays = 7) {
  try {
    if (typeof weeklyLeftPct !== 'number' || weeklyResetEpoch == null) return false;
    const daysToReset = Math.max(0, (weeklyResetEpoch * 1000 - nowMs) / 86_400_000);
    const elapsedDays = Math.max(1, windowDays - daysToReset);
    const usedPct = Math.max(0, 100 - weeklyLeftPct);
    return (usedPct / elapsedDays) * daysToReset > weeklyLeftPct;
  } catch {
    return false;
  }
}

/**
 * Pure trend helper. Returns { slope, projectedEmptyAt, willRunDryBeforeReset }.
 * - history: array of { t: <ms>, cw: <weeklyPct|null> }
 * - currentPct: current weekly % (used for projection)
 * - weeklyResetEpoch: epoch seconds of next weekly reset (or null)
 * - nowMs: current time in ms
 */
export function projectWeeklyTrend(history, currentPct, weeklyResetEpoch, nowMs) {
  const noTrend = { slope: null, projectedEmptyAt: null, willRunDryBeforeReset: false };
  try {
    if (!Array.isArray(history) || history.length < 2) return noTrend;

    const lookbackFloor = nowMs - TREND_LOOKBACK_MIN * 60000;
    // Keep only valid points: non-null cw, within lookback window
    const pts = history.filter(
      p => p != null && typeof p.t === 'number' && typeof p.cw === 'number' && p.t >= lookbackFloor
    );

    if (pts.length < 2) return noTrend;

    const earliest = pts[0], latest = pts[pts.length - 1];
    if ((latest.t - earliest.t) < TREND_MIN_SPAN_MIN * 60000) return noTrend;

    // Least-squares slope of cw vs t (pct per ms)
    const n = pts.length;
    let sumT = 0, sumCw = 0, sumTCw = 0, sumT2 = 0;
    for (const { t, cw } of pts) { sumT += t; sumCw += cw; sumTCw += t * cw; sumT2 += t * t; }
    const denom = n * sumT2 - sumT * sumT;
    const slope = denom === 0 ? 0 : (n * sumTCw - sumT * sumCw) / denom;

    if (slope >= 0) {
      // Flat or refilling — no dry risk
      return { slope, projectedEmptyAt: null, willRunDryBeforeReset: false };
    }

    // slope < 0: project when currentPct reaches 0
    const projectedEmptyAt = nowMs + (currentPct / (-slope));
    const willRunDryBeforeReset = weeklyResetEpoch != null
      && projectedEmptyAt < weeklyResetEpoch * 1000;

    return { slope, projectedEmptyAt, willRunDryBeforeReset };
  } catch {
    return noTrend;
  }
}

/**
 * formatIfBelow — the critical safety net for the before-every-big-op path.
 * Fires ONLY on the weekly window, ONLY when:
 *   - weekly is NOT resetting soon (>90min away or unknown reset), AND
 *   - weeklyPct != null, AND
 *   - weeklyPct < FLOOR_PCT (11% → approaching 10%)
 *     OR (weeklyPct < WATCH_PCT AND weeklyTrend.willRunDryBeforeReset === true)
 *
 * The 5h note and trend status live in formatSnapshot (the once-per-session glance).
 * The `threshold` param is kept for back-compat but the weekly decision uses
 * FLOOR_PCT/WATCH_PCT/trend, not the param.
 */
export function formatIfBelow(state, threshold, nowMs) {
  try {
    const c = state?.claude, x = state?.codex;

    // Same predicate the glance uses — the gate and the glance must agree.
    if (!weeklyIsConstraining(c, nowMs)) return '';

    const claudeWeeklyPct = c.weeklyPct;
    const trend = c?.weeklyTrend ?? null;
    const trendSuffix = (claudeWeeklyPct < WATCH_PCT && trend?.willRunDryBeforeReset === true)
      ? ', on track to run dry before reset' : '';
    const codexWeeklyPct = x?.weeklyPct ?? null;
    const codexWeeklyHealthy = codexWeeklyPct != null && codexWeeklyPct >= CODEX_HEALTHY_PCT;

    const advice = routingAdvice(codexWeeklyPct, state?.codex?.probe);
    const lines = [
      `⚠ Claude weekly critically low (${claudeWeeklyPct}%)${trendSuffix}`,
      codexWeeklyHealthy ? `Claude is the constraint; ${advice}` : advice,
    ];

    const { label } = ageStr(state?.generatedAt, nowMs);
    lines.push(`(${label})`);
    return lines.join('\n');
  } catch {
    return '';
  }
}

function fiveHourResetNote(fiveHourResetsAt, nowMs) {
  if (fiveHourResetsAt == null) return '';
  const minsUntil = Math.round((fiveHourResetsAt * 1000 - nowMs) / 60000);
  if (minsUntil <= 0) return '';
  const h = Math.floor(minsUntil / 60), m = minsUntil % 60;
  return `, resets in ${h > 0 ? h + 'h ' : ''}${m}m`;
}

/**
 * pickClaudeWindows — carry-forward on transient fetch failure.
 *
 * Returns:
 *   - freshWin if it is non-null (the fetch succeeded; use it).
 *   - A window-subset from prevState.claude if freshWin is null, prevState has a
 *     numeric weeklyPct, and prevState.generatedAt is within maxStaleMs of nowMs.
 *   - null otherwise.
 *
 * Pure, never throws.
 */
export function pickClaudeWindows(freshWin, prevState, nowMs, maxStaleMs = 15 * 60 * 1000) {
  try {
    if (freshWin != null) return freshWin;
    const c = prevState?.claude;
    if (typeof c?.weeklyPct !== 'number') return null;
    const t = Date.parse(prevState?.generatedAt);
    if (Number.isNaN(t)) return null;
    if (nowMs - t >= maxStaleMs) return null;
    return {
      fiveHourPct:      c.fiveHourPct      ?? null,
      weeklyPct:        c.weeklyPct,
      fiveHourResetsAt: c.fiveHourResetsAt ?? null,
      weeklyResetsAt:   c.weeklyResetsAt   ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * transcriptUsageLines — lazily yield the usage-bearing lines of every Claude transcript
 * touched since cutoffMs. One file is held in memory at a time and only lines that can
 * carry a usage block are yielded. The previous implementation spread EVERY line of every
 * transcript from the last 8 days into one array (790 files / 545 MB on 2026-09-10) and
 * the refresher died with a V8 heap OOM on every launchd tick, freezing the snapshot.
 */
export function* transcriptUsageLines(root, cutoffMs) {
  if (!root || !existsSync(root)) return;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      if (!e.name.endsWith('.jsonl')) continue;
      let mtime;
      try { mtime = statSync(p).mtimeMs; } catch { continue; }   // rotated away mid-walk
      if (mtime < cutoffMs) continue;
      for (const line of fileLines(p)) {
        if (line.includes('"usage"')) yield line;
      }
    }
  }
}

const GATE_STALE_MIN = 15;        // same threshold formatSnapshot uses to flag the glance as stale
const FIVE_HOUR_DENY_PCT = 10;    // hard floor for refusing a fan-out. NOT WATCH_PCT: a rolling
                                  // 5h window sits under 30% for most of any heavy cycle, so a
                                  // 30% floor blocked every Workflow for hours (2026-09-10).
const FIVE_HOUR_RESET_GRACE_MIN = 15;  // about to roll over (or already has) -> don't block

/**
 * gateDecision — the PreToolUse verdict for a big-spend tool call, derived from POSTURE
 * (see computePosture) so the gate and the per-prompt banner can never disagree.
 *
 *   Workflow (a fan-out of many agents) is ALLOWED only in FULL posture. In every other
 *     tier a fan-out started now is the thing that empties a 5h window in an hour.
 *   Agent / Task (a single subagent) is ALLOWED in FULL / NORMAL / LEAN (LEAN carries the
 *     ≤2-agents note) and DENIED in HOLD.
 *   No snapshot, or a stale one, is NORMAL — Workflow denied, Agent allowed — never FULL:
 *     the whole point is to never bust the window, so unknown is not the same as healthy.
 *     A stale reading that was already empty stays HOLD (a 429 on the usage API is not a refill).
 *
 * Returns { decision: 'allow' | 'deny', reason: string }. Pure, null-safe, never throws.
 */
// ---------- owner ultracode opt-in (2026-10-01) ----------
// The owner's own prompt saying "ultracode" lets a SMALL workflow through NORMAL, for that turn
// only. It never opens LEAN or HOLD, and it never overrides a 5h window that is already the
// constraint: "the bigger issue is ultracode blowing through the 5h window."
const ULTRACODE_OPTIN_MAX_AGE_MIN = 180;      // a turn is long; an opt-in from hours ago is not this turn
const ULTRACODE_MIN_FIVE_HOUR_PCT = 70;       // a fan-out can spend tens of points; start with room

export function promptRequestsUltracode(prompt) {
  const text = String(prompt ?? '').toLowerCase();
  if (!/\bultracode\b/.test(text)) return false;
  return !/\b(no|not|without|don'?t|do not|stop|disable)\b[^.!?\n]{0,20}\bultracode\b|\bultracode\s+(off|disabled)\b/.test(text);
}

export function ultracodeOptInActive(marker, sessionId, nowMs) {
  if (!marker || !sessionId || marker.sessionId !== sessionId || typeof marker.at !== 'number') return false;
  return nowMs - marker.at >= 0 && nowMs - marker.at < ULTRACODE_OPTIN_MAX_AGE_MIN * 60000;
}

function fiveHourCanCarryAWorkflow(state) {
  const c = state?.claude;
  if (!c || typeof c.fiveHourPct !== 'number' || c.fiveHourPct < ULTRACODE_MIN_FIVE_HOUR_PCT) return false;
  const burn = c.fiveHourBurn;
  return !(burn && typeof burn.ratePctPerMin === 'number' && burn.ratePctPerMin > 0 && burn.willRunDryBeforeReset);
}

export function gateDecision(state, { toolName, ownerUltracode = false } = {}, nowMs) {
  try {
    const p = computePosture(state, nowMs);
    const isWorkflow = toolName === 'Workflow';
    const isAgent = toolName === 'Agent' || toolName === 'Task';
    const why = p.reasons.join('; ');
    if (isWorkflow && p.tier === 'NORMAL' && ownerUltracode && fiveHourCanCarryAWorkflow(state)) {
      return {
        decision: 'allow',
        reason: `⚡ NORMAL (${why}) — the owner asked for ultracode this turn, so a SMALL workflow is allowed: `
          + `≤5 agents, effort low/medium for mechanical stages, no loop-until-dry. `
          + `The 5h window is the thing to protect; the gate cannot stop a workflow once it is running.`,
      };
    }
    if (isWorkflow && p.tier !== 'FULL') {
      return {
        decision: 'deny',
        reason: `⛔ Workflow blocked — posture ${p.tier} (${why}). A multi-agent fan-out started now is `
          + `how a 5h window disappears in an hour. Use single Agent calls`
          + `${p.tier === 'LEAN' ? ' (≤2 per task)' : p.tier === 'HOLD' ? ' — none in HOLD' : ''}, or wait for the reset.`,
      };
    }
    if (isAgent && p.tier === 'HOLD') {
      return { decision: 'deny', reason: `⛔ Agent blocked — posture HOLD (${why}). Do the work directly; anything large waits for the reset.` };
    }
    if (isAgent && p.tier === 'LEAN') {
      return { decision: 'allow', reason: `⚡ LEAN (${why}) — ≤2 agents per task; scouts on haiku/sonnet (Explore with model: haiku).` };
    }
    if (p.tier !== 'FULL') return { decision: 'allow', reason: `⚡ ${p.tier} (${why})` };
    return { decision: 'allow', reason: '' };
  } catch {
    return { decision: 'allow', reason: '' };
  }
}
/**
 * fileLines — yield a file's lines one at a time from fixed-size byte chunks. Never holds
 * the whole file as a JS string: a 509 MB Codex session read with readFileSync('utf8') +
 * split('\n') needs several GB of heap and killed the refresher on 2026-09-10. Lines are
 * split on 0x0A in the raw bytes and decoded individually, so multi-byte characters that
 * straddle a chunk boundary are never torn. A missing or unreadable file yields nothing.
 */
export function* fileLines(path, { chunkBytes = 1 << 20 } = {}) {
  let fd;
  try { fd = openSync(path, 'r'); } catch { return; }
  try {
    const chunk = Buffer.allocUnsafe(chunkBytes);
    let parts = [];   // pieces of the current, not-yet-terminated line
    for (;;) {
      let n;
      try { n = readSync(fd, chunk, 0, chunkBytes, null); } catch { break; }
      if (n === 0) break;
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(10, start);
        if (nl === -1 || nl >= n) break;
        if (parts.length === 0) {
          yield chunk.toString('utf8', start, nl);
        } else {
          parts.push(Buffer.from(chunk.subarray(start, nl)));
          yield Buffer.concat(parts).toString('utf8');
          parts = [];
        }
        start = nl + 1;
      }
      // Copy the tail: `chunk` is reused by the next readSync. Pieces accumulate in an
      // array and are joined once per line — concatenating on every chunk made a line
      // spanning k chunks cost O(k squared) (1.8 s for a 128 MB line, measured 2026-09-10).
      if (start < n) parts.push(Buffer.from(chunk.subarray(start, n)));
    }
    if (parts.length) yield Buffer.concat(parts).toString('utf8');
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

// ============================================================================
// Budget POSTURE — the dial, not just the gate.
//
// The gate answers "may this fan-out start?". Posture answers "how hard should this
// session be working right now?" and is injected on every prompt (UserPromptSubmit),
// shown on the status line, and is what the gate reads. Percentages are REMAINING.
//
// Why a slope and a reserve: on 2026-09-13 the owner reported a single ultracode task
// taking the whole 5h window in about an hour. A threshold on the current percentage
// reacts after the damage; the burn RATE reacts fifteen minutes in. And "never hit the
// limit" means the floor is a reserve (RESERVE_PCT), not 0%.
// ============================================================================
export const RESERVE_PCT = 15;          // the 5h window is "empty" here — keep this for the human
const BURN_LOOKBACK_MIN = 45;           // samples older than this describe a different workload
const BURN_MIN_SPAN_MIN = 5;            // need this much history before trusting a slope
const BURN_MIN_POINTS = 3;
const BURN_RESET_JUMP_PCT = 5;          // remaining% rising by more than this = the window reset
const BURN_HISTORY_MAX = 300;
// CALIBRATION 2026-09-13 (claude-opus-5[1m], CLI 2.1.270). The slope trigger below was sized
// against an assumed ~1.5-2%/min for a heavy ultracode task. Measured on real counters, that
// is 5-10x too high: an 11-agent ultracode workflow running alongside five other live sessions
// (one of them 441 turns) moved the 5h window ~0.13-0.45%/min in aggregate. So a single heavy
// task is well under 0.2%/min and minutesToReserve is almost always large.
// Consequence: HOLD-by-slope is now a BACKSTOP, not the primary control — the percentage
// floors below do the real work, and the 7-day window is the binding one (5h sat at 4% used
// while the week was at 67%). Left deliberately untuned: it under-fires rather than
// over-fires, and a gate that fires on correct behaviour gets switched off. Do not "fix" this
// by shortening the window without re-measuring first.
// Measured since: Fable 5.1 ~1.0%/min with three sessions (2026-09-15), inside the original
// design assumption, so the knobs are sized for the fastest burner in use. Opus 5.5 (CLI
// 2.1.280, 2026-09-23) ~0.1%/min with two sessions, one at ultracode (0 -> 2% used in the first
// 18 min of a window; small n). Left unchanged: the slope never fires at that rate, and Fable is
// still one /model away.
// Caveat on attribution: the 5h percentage is ACCOUNT-WIDE, but this guidance is delivered
// per-session. With several sessions live, a session reading "burning 0.4%/min" cannot tell
// its own workflow from someone else's marathon.
const HOLD_MINUTES_TO_RESERVE = 20;     // reserve this close at the current rate → HOLD now
const FIVE_HOUR_LEAN_PCT = 30;
const FIVE_HOUR_NORMAL_PCT = 55;
// Owner override, 2 Oct 2026: a one-day "lower floor today" choice. Self-expiring: from local
// midnight the floor is 12 again.
const OWNER_BURN_FROM_MS = Date.parse('2026-10-02T05:45:00+10:00');
const OWNER_BURN_UNTIL_MS = Date.parse('2026-10-03T00:00:00+10:00');
const WEEKLY_HOLD_PCT = 12;             // = FLOOR_PCT; the week is the scarce budget
const weeklyHoldPct = (nowMs) => {
  const t = nowMs ?? Date.now();
  return t >= OWNER_BURN_FROM_MS && t < OWNER_BURN_UNTIL_MS ? 2 : WEEKLY_HOLD_PCT;
};
const WEEKLY_LEAN_PCT = 20;
const WEEKLY_RESOLUTION_PCT = 1;        // the weekly figure is reported to ~1 point
const WEEKLY_HORIZON_MIN = 720;         // only trust a burn projection within 12h of the weekly reset
const WEEKLY_NORMAL_PCT = 30;           // = WATCH_PCT
// Trending dry caps at NORMAL (Workflow blocked, so ultracode cannot fan out; single agents
// allowed) until the week itself is low. Was 50: re-measured 2026-10-01 on Opus 5.5 at
// medium — an afternoon of agents moved the week 41% -> 38%, so LEAN's agent cap was taxing
// cheap work while the real burner, the ultracode fan-out, is what NORMAL already stops.
const WEEKLY_TREND_LEAN_PCT = 20;       // = WEEKLY_LEAN_PCT
const TIERS = ['FULL', 'NORMAL', 'LEAN', 'HOLD'];

const validPoint = (p) => p != null && typeof p.t === 'number' && typeof p.fh === 'number';

/** Append a {t, fh} sample. Prunes beyond the lookback; a window reset (remaining% jumping
 *  up) discards the older points, which now describe a dead window. Pure. */
export function recordFiveHourSample(history, sample, nowMs) {
  const floor = nowMs - BURN_LOOKBACK_MIN * 60000;
  let h = (Array.isArray(history) ? history : []).filter((p) => validPoint(p) && p.t >= floor);
  if (validPoint(sample) && sample.t >= floor) {
    const last = h[h.length - 1];
    if (last && sample.fh > last.fh + BURN_RESET_JUMP_PCT) h = [];
    h.push(typeof sample.wk === 'number'
      ? { t: sample.t, fh: sample.fh, wk: sample.wk }
      : { t: sample.t, fh: sample.fh });
  }
  return h.length > BURN_HISTORY_MAX ? h.slice(h.length - BURN_HISTORY_MAX) : h;
}

/** Least-squares burn rate of the 5h window over the recent samples, projected to the
 *  RESERVE line (not 0%) and compared with the time to reset. Pure, never throws. */
export function projectFiveHourBurn(history, currentPct, resetEpoch, nowMs) {
  const minutesToReset = resetEpoch != null ? Math.max(0, (resetEpoch * 1000 - nowMs) / 60000) : null;
  const none = { ratePctPerMin: null, minutesToReserve: null, minutesToReset, willRunDryBeforeReset: false };
  try {
    const floor = nowMs - BURN_LOOKBACK_MIN * 60000;
    let pts = (Array.isArray(history) ? history : []).filter((p) => validPoint(p) && p.t >= floor);
    // Only the points since the last reset (a jump UP in remaining%) describe this window.
    let cut = 0;
    for (let i = 1; i < pts.length; i += 1) if (pts[i].fh > pts[i - 1].fh + BURN_RESET_JUMP_PCT) cut = i;
    pts = pts.slice(cut);
    if (pts.length < BURN_MIN_POINTS) return none;
    if ((pts[pts.length - 1].t - pts[0].t) < BURN_MIN_SPAN_MIN * 60000) return none;
    const n = pts.length;
    const t0 = pts[0].t;   // centre time to keep the sums well-conditioned
    let sT = 0, sF = 0, sTF = 0, sTT = 0;
    for (const { t, fh } of pts) { const x = (t - t0) / 60000; sT += x; sF += fh; sTF += x * fh; sTT += x * x; }
    const denom = n * sTT - sT * sT;
    if (denom === 0) return none;
    const slopePerMin = (n * sTF - sT * sF) / denom;   // remaining% per minute; negative = burning
    if (slopePerMin >= 0) return { ...none, ratePctPerMin: 0 };
    const ratePctPerMin = -slopePerMin;
    const cur = typeof currentPct === 'number' ? currentPct : pts[n - 1].fh;
    const minutesToReserve = Math.max(0, (cur - RESERVE_PCT) / ratePctPerMin);
    // No reset time known: assume the longest a window can have left (5h) — conservative.
    const horizon = minutesToReset ?? 300;
    return { ratePctPerMin, minutesToReserve, minutesToReset, willRunDryBeforeReset: minutesToReserve < horizon };
  } catch { return none; }
}

/** Can the weekly remainder still be SPENT before the weekly window resets?
 *  The 5h window has had a burn term since it was written; the weekly one had only
 *  a percentage floor and a flat 90-minute resetsSoon() escape hatch shared with the
 *  5h window — 30% of a 5h window but 0.9% of a weekly one, so it never opened.
 *  Least-squares over the `wk` series, projected to EMPTY (not to a reserve: near a
 *  reset the whole remainder is the thing at stake). Pure, never throws. */
export function projectWeeklyBurn(history, currentPct, resetEpoch, nowMs) {
  const minutesToReset = resetEpoch != null ? Math.max(0, (resetEpoch * 1000 - nowMs) / 60000) : null;
  const none = { ratePctPerMin: null, minutesToEmpty: null, minutesToReset, willRunDryBeforeReset: false };
  try {
    const floor = nowMs - BURN_LOOKBACK_MIN * 60000;
    const ok = (p) => p != null && typeof p.t === 'number' && typeof p.wk === 'number';
    let pts = (Array.isArray(history) ? history : []).filter((p) => ok(p) && p.t >= floor);
    let cut = 0;
    for (let i = 1; i < pts.length; i += 1) if (pts[i].wk > pts[i - 1].wk + BURN_RESET_JUMP_PCT) cut = i;
    pts = pts.slice(cut);
    if (pts.length < BURN_MIN_POINTS) return none;
    if ((pts[pts.length - 1].t - pts[0].t) < BURN_MIN_SPAN_MIN * 60000) return none;
    const n = pts.length, t0 = pts[0].t;
    let sT = 0, sF = 0, sTF = 0, sTT = 0;
    for (const { t, wk } of pts) { const x = (t - t0) / 60000; sT += x; sF += wk; sTF += x * wk; sTT += x * x; }
    const denom = n * sTT - sT * sT;
    if (denom === 0) return none;
    const slopePerMin = (n * sTF - sT * sF) / denom;
    const spanMin = (pts[n - 1].t - pts[0].t) / 60000;
    // A FLAT weekly series is not "no data". The weekly figure moves about a point
    // an hour, so over a 45-minute lookback it frequently does not move at all —
    // and reading that as unknown would leave this projection inert in exactly the
    // case it exists for. Not moving bounds the rate ABOVE at one resolution step
    // per observed span. Using that bound is conservative in the right direction:
    // we relax only when even the fastest rate consistent with the observation
    // cannot exhaust the window. Over a short span the bound is too loose to mean
    // anything, which the willRunDry comparison then reflects on its own.
    const ratePctPerMin = slopePerMin >= 0
      ? (spanMin > 0 ? WEEKLY_RESOLUTION_PCT / spanMin : null)
      : -slopePerMin;
    if (ratePctPerMin == null || ratePctPerMin <= 0) return { ...none, ratePctPerMin: 0 };
    const cur = typeof currentPct === 'number' ? currentPct : pts[n - 1].wk;
    const minutesToEmpty = Math.max(0, cur / ratePctPerMin);
    return {
      ratePctPerMin, minutesToEmpty, minutesToReset,
      willRunDryBeforeReset: minutesToReset != null ? minutesToEmpty < minutesToReset : true,
    };
  } catch { return none; }
}

/** Fold a statusline rate_limits sample (USED percentages) into the OAuth-shaped state
 *  (REMAINING percentages) when it is newer. The statusline is fed by every API response,
 *  so in an active session it always wins; the OAuth poll only matters between sessions. */
export function mergeLiveRateLimits(state, live, nowMs) {
  try {
    if (!live || typeof live.fetchedAt !== 'number') return state;
    const prev = state?.claude ?? null;
    const prevAt = typeof prev?.windowsFetchedAt === 'number'
      ? prev.windowsFetchedAt : (Date.parse(state?.generatedAt ?? '') || 0);
    if (live.fetchedAt <= prevAt) return state;
    const rem = (w) => (w && typeof w.usedPct === 'number')
      ? Math.round((100 - Math.min(100, Math.max(0, w.usedPct))) * 10) / 10 : null;
    const reset = (w, fallback) => {
      const e = toEpoch(w?.resetsAt);
      return e !== null && e * 1000 > nowMs ? e : (fallback ?? null);
    };
    const fiveHourPct = rem(live.fiveHour) ?? prev?.fiveHourPct ?? null;
    const weeklyPct = rem(live.sevenDay) ?? prev?.weeklyPct ?? null;
    const weeklyResetsAt = reset(live.sevenDay, prev?.weeklyResetsAt);
    const claude = {
      ...(prev ?? {}),
      fiveHourPct, weeklyPct,
      fiveHourResetsAt: reset(live.fiveHour, prev?.fiveHourResetsAt),
      weeklyResetsAt, resetsAt: weeklyResetsAt,
      windowsFetchedAt: live.fetchedAt,
      fiveHourBurn: live.fiveHourBurn ?? prev?.fiveHourBurn ?? null,
      // The weekly burn is what makes the weekly window time-aware rather than a
      // bare percentage floor. Without it the dial cannot tell a week it is about
      // to exhaust from one whose remainder will expire unspent at the reset.
      weeklyBurn: live.sevenDayBurn ?? prev?.weeklyBurn ?? null,
      weeklyTrend: prev?.weeklyTrend ?? null,
    };
    return { ...(state ?? { codex: null }), generatedAt: state?.generatedAt ?? new Date(nowMs).toISOString(), claude };
  } catch { return state; }
}

const rate1 = (r) => (Math.round(r * 10) / 10).toFixed(1);
const minsLabel = (m) => {
  const n = Math.max(0, Math.round(m)); const h = Math.floor(n / 60), r = n % 60;
  return h > 0 ? `${h}h ${r}m` : `${r}m`;
};

/** The tier this session should work at, with the reasons. Pure, null-safe, never throws. */
export function computePosture(state, nowMs) {
  const out = (rank, reasons, extra = {}) => ({ tier: TIERS[rank], rank, reasons, ...extra });
  try {
    const c = state?.claude;
    if (!c || (c.fiveHourPct == null && c.weeklyPct == null)) {
      return out(1, ['no budget reading — is the ai-budget refresher / statusline running?'],
        { stale: true, fiveHour: null, weekly: null });
    }
    const readingAt = typeof c.windowsFetchedAt === 'number'
      ? new Date(c.windowsFetchedAt).toISOString() : state?.generatedAt;
    const { mins, label } = ageStr(readingAt, nowMs);
    const stale = !(Math.abs(mins) <= GATE_STALE_MIN);
    let rank = 0;
    const reasons = [];
    const bump = (r, why) => { if (r > rank) rank = r; if (why) reasons.push(why); };

    // --- the 5h window ---
    const fh = c.fiveHourPct;
    const minutesToReset = c.fiveHourResetsAt != null ? (c.fiveHourResetsAt * 1000 - nowMs) / 60000 : null;
    const fhResetsSoon = minutesToReset != null && minutesToReset < FIVE_HOUR_RESET_GRACE_MIN;
    const burn = c.fiveHourBurn ?? null;
    if (fhResetsSoon) {
      reasons.push(`5h resets in ${minsLabel(minutesToReset)} — not binding`);
    } else if (typeof fh === 'number') {
      if (fh <= RESERVE_PCT) bump(3, `5h at ${fh}% — reserve line (${RESERVE_PCT}%)`);
      else if (fh <= FIVE_HOUR_LEAN_PCT) bump(2, `5h ${fh}% left`);
      else if (fh <= FIVE_HOUR_NORMAL_PCT) bump(1, `5h ${fh}% left`);
      if (burn && typeof burn.ratePctPerMin === 'number' && burn.ratePctPerMin > 0 && burn.willRunDryBeforeReset) {
        const m = burn.minutesToReserve ?? Infinity;
        const r = burn.minutesToReset != null ? `, reset in ${minsLabel(burn.minutesToReset)}` : '';
        if (m <= HOLD_MINUTES_TO_RESERVE) bump(3, `burning ${rate1(burn.ratePctPerMin)}%/min — hits the ${RESERVE_PCT}% reserve in ~${minsLabel(m)}${r}`);
        else bump(2, `burning ${rate1(burn.ratePctPerMin)}%/min — reserve in ~${minsLabel(m)}${r}`);
      }
    }

    // --- the week: the scarce budget ---
    const wk = c.weeklyPct;
    // A weekly window you cannot EXHAUST before it resets is not a constraint —
    // and holding budget back through a reset simply destroys it. Only trust this
    // near the boundary: a 3-hour slope extrapolated over days is not evidence
    // (the same caveat the weeklyTrend bump below carries).
    const wb = c.weeklyBurn ?? null;
    const wkMinsToReset = c.weeklyResetsAt != null
      ? Math.max(0, (c.weeklyResetsAt * 1000 - nowMs) / 60000) : null;
    const weeklyUnspendable = !!wb
      && typeof wb.ratePctPerMin === 'number' && wb.ratePctPerMin > 0
      && wb.willRunDryBeforeReset === false
      && wkMinsToReset != null && wkMinsToReset <= WEEKLY_HORIZON_MIN;
    if (weeklyUnspendable) {
      reasons.push(`week ${wk}% left but resets in ${minsLabel(wkMinsToReset)} at ${rate1(wb.ratePctPerMin)}%/min — not spendable, not binding`);
    }
    if (typeof wk === 'number' && !weeklyUnspendable && !resetsSoon(c.weeklyResetsAt, nowMs)) {
      if (wk <= weeklyHoldPct(nowMs)) bump(3, `week ${wk}% left — hard floor`);
      else if (wk <= WEEKLY_LEAN_PCT) bump(2, `week ${wk}% left`);
      else if (wk <= WEEKLY_NORMAL_PCT) bump(1, `week ${wk}% left`);
      // A dry-trending week is a 3-hour slope extrapolated over days: decisive when the
      // week is already half gone, a Monday-morning false alarm when it is not.
      if (c.weeklyTrend?.willRunDryBeforeReset === true) {
        bump(wk <= WEEKLY_TREND_LEAN_PCT ? 2 : 1, 'week trending dry before its reset');
      }
    }

    // --- unknown is not healthy ---
    if (stale) bump(1, `reading stale (${label})`);

    return out(rank, reasons, {
      stale, readingLabel: label,
      fiveHour: { pct: fh ?? null, minutesToReset, resetsSoon: fhResetsSoon, burn },
      weekly: { pct: wk ?? null, trend: c.weeklyTrend ?? null },
    });
  } catch {
    return out(1, ['posture unavailable'], { stale: true, fiveHour: null, weekly: null });
  }
}

const TIER_RULES = {
  FULL: '',
  NORMAL: 'Posture NORMAL: no Workflow (ultracode stays off — no multi-agent fan-outs); single Agent calls are fine, sized to the task.',
  LEAN: 'Posture LEAN: no Workflow; ≤2 Agent calls per task, scouts on haiku/sonnet (Explore with model: haiku); keep replies terse.',
  HOLD: 'Posture HOLD: no agents, no Workflow — do only what is asked, directly, and say when a task should wait for the reset.',
};
const SIZING_CHECK = 'Size the task before spending: trivial → answer directly; bounded → one Agent at most; '
  + 'open-ended → a workflow, and only in FULL. State the agent count before any fan-out.';

/** The UserPromptSubmit banner: one status line, the tier rule (if any), the sizing check. */
/**
 * Local wall-clock time, stated every prompt.
 *
 * Added after a session in which the assistant repeatedly said "tonight" and "this
 * evening" to a user who had been working since morning. The model had been reading UTC
 * log timestamps (e.g. ...T01:12Z) as if they were local wall-clock time.
 *
 * Dates alone do not fix this: the system prompt carries the date, so the error
 * was never about WHICH DAY. It was about time of day, which nothing in context
 * carried at all. Deriving it from a log timestamp is exactly the mistake.
 *
 * Uses the machine's own zone rather than a hardcoded one, so it stays correct
 * if the user travels — calendars authored in another zone show the same problem.
 */
export function localNow(nowMs = Date.now()) {
  try {
    const d = new Date(nowMs);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const stamp = d.toLocaleString('en-AU', {
      weekday: 'short', day: 'numeric', month: 'short',
      hour: 'numeric', minute: '2-digit', hour12: true,
    });
    return `🕐 ${stamp} (${zone})`;
  } catch { return ''; }
}

export function formatPostureContext(p, nowMs) {
  try {
    const parts = [];
    const f = p.fiveHour, w = p.weekly;
    if (f && typeof f.pct === 'number') {
      let s = `5h ${f.pct}% left`;
      const b = f.burn;
      if (b && typeof b.ratePctPerMin === 'number' && b.ratePctPerMin > 0) {
        s += `, burning ${rate1(b.ratePctPerMin)}%/min`;
        if (b.minutesToReserve != null && b.willRunDryBeforeReset) s += ` → reserve in ~${minsLabel(b.minutesToReserve)}`;
      }
      if (f.minutesToReset != null) s += `, resets in ${minsLabel(f.minutesToReset)}`;
      parts.push(s);
    } else parts.push('5h n/a');
    if (w && typeof w.pct === 'number') parts.push(`week ${w.pct}%${w.trend?.willRunDryBeforeReset ? ' (trending dry)' : ''}`);
    if (p.stale) parts.push(`⚠ ${p.reasons.find((r) => /stale|no budget/.test(r)) ?? 'reading stale'}`);
    const lines = [`${localNow(nowMs)}`, `⚡ ${p.tier} — ${parts.join(' · ')}`];
    if (TIER_RULES[p.tier]) lines.push(TIER_RULES[p.tier]);
    lines.push(SIZING_CHECK);
    return lines.join('\n');
  } catch { return ''; }
}

// ============================================================================
// Model-change trigger — the "recheck this when a new model comes out" to-do.
//
// A user who had built this kind of thing before had seen it rot when the
// models changed underneath it. Effort levels, what ultracode means, what hooks may
// change, the rate_limits fields, and the burn rate of a heavy task are ALL model- or
// CLI-version-dependent. A calendar reminder rots the same way; a trigger does not.
// The statusline sees model.id and version on every update: the first time either is
// new relative to the VERIFIED baseline, a flag is raised and the posture banner nags
// every prompt until `ai-budget.mjs model-ack` records the new baseline.
// ============================================================================
const semverParts = (s) => String(s).split('+')[0].split('-')[0].split('.').map((x) => Number(x) || 0);
function semverGt(a, b) {
  const x = semverParts(a), y = semverParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

/** seen: { verified: {modelId, version, at, also: [ids]}, last, flag } — pure, never throws. */
export function noteModelSighting(seen, current, nowMs) {
  try {
    const cur = { modelId: current?.modelId ?? null, version: current?.version ?? null };
    if (!seen?.verified?.modelId) {
      if (!cur.modelId) return { seen: seen ?? null, flag: null };
      return { seen: { verified: { modelId: cur.modelId, version: cur.version, at: nowMs, also: [] }, last: cur, flag: null }, flag: null };
    }
    const v = seen.verified;
    // A context-window suffix ("[1m]") is the same model: same effort levels, same pricing
    // (no 1M premium), same burn. The 2026-09-13 recheck ran end to end for opus-5 → opus-5[1m].
    const baseId = (id) => String(id).replace(/\[[^\]]*\]$/, '');
    const verifiedIds = [v.modelId, ...(Array.isArray(v.also) ? v.also : [])].filter(Boolean).map(baseId);
    let flag = seen.flag ?? null;
    if (cur.modelId && !verifiedIds.includes(baseId(cur.modelId))) {
      // Keep `from` only across MODEL flags. A version flag's `from` is a CLI version, and
      // inheriting it produced "2.1.275 → claude-opus-5-5[1m]" (2026-09-23).
      const from = flag?.kind === 'model' ? (flag.from ?? v.modelId) : v.modelId;
      flag = { kind: 'model', from, to: cur.modelId, at: flag?.at ?? nowMs };
    } else if (cur.version && v.version && semverGt(cur.version, v.version) && flag?.kind !== 'model') {
      // Only a NEWER version is a release. A lower one is a running process that predates
      // an on-disk upgrade (2026-09-13: the bar nagged "2.1.270 → 2.1.269" all afternoon).
      flag = { kind: 'version', from: flag?.from ?? v.version, to: cur.version, at: flag?.at ?? nowMs };
    }
    return { seen: { ...seen, last: cur, flag }, flag };
  } catch { return { seen: seen ?? null, flag: null }; }
}

/** model-ack: the current model/version becomes the baseline; every previously verified
 *  model stays verified, so switching between two known models never re-flags. */
export function acknowledgeModel(seen, nowMs) {
  const v = seen?.verified ?? null;
  const last = seen?.last ?? null;
  const modelId = last?.modelId ?? seen?.flag?.to ?? v?.modelId ?? null;
  if (!modelId) return { ...(seen ?? {}), flag: null };
  const also = new Set([...(v ? [v.modelId, ...(v.also ?? [])] : [])].filter((x) => x && x !== modelId));
  // Take the version from the FLAG when the flag is what we are acknowledging.
  // `last` is the last SIGHTING, which lags: on 2026-09-15 the flag said
  // 2.1.270 -> 2.1.271 while `last.version` was still 2.1.270, so the ack
  // recorded the version it had just been told was out of date, cleared the
  // flag, and the same nag re-fired on the next sighting. modelId (above)
  // already falls back to flag.to; the version simply never got the same
  // treatment.
  // 2026-09-23: and `last` can also LEAD the flag. The 2026-09-18 ack of "2.1.274 -> 2.1.275"
  // ran while 2.1.276 was live, banked 2.1.275, and the next sighting re-flagged at once.
  // Bank whichever of the two is newer.
  const flagVersion = seen?.flag?.kind === 'version' ? seen.flag.to : null;
  const lastVersion = last?.version ?? null;
  const version = (flagVersion && lastVersion)
    ? (semverGt(lastVersion, flagVersion) ? lastVersion : flagVersion)
    : (flagVersion ?? lastVersion ?? v?.version ?? null);
  return { ...(seen ?? {}), verified: { modelId, version, at: nowMs, also: [...also] }, flag: null };
}

export function formatModelChangeNotice(flag) {
  if (!flag || !flag.to) return '';
  const what = flag.kind === 'version' ? 'New Claude Code version' : 'New model';
  return `⚠ ${what} since the budget dial was verified (${flag.from} → ${flag.to}). `
    + `Invoke the budget-dial-recheck skill this session, then run: node ~/.claude/bin/ai-budget.mjs model-ack`;
}
