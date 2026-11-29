#!/usr/bin/env node
import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { summariseCodexRateLimits, looksLikeRateLimitLine, parseCodexRetryAt, shouldProbeCodex,
         sumClaudeTranscriptTokens, parseClaudeUsageWindows, formatSnapshot, formatIfBelow,
         transcriptUsageLines, gateDecision, fileLines,
         projectWeeklyTrend, pickClaudeWindows, shouldFetchClaudeUsage, usageRetryAtFromResponse,
         mergeLiveRateLimits, computePosture, formatPostureContext,
         acknowledgeModel, formatModelChangeNotice, weeklyPaceRunsDry,
         promptRequestsUltracode, ultracodeOptInActive, newestAstraFromCache } from './ai-budget-lib.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const HOME = homedir();
const STATE = join(HOME, '.claude', '.cache', 'ai-budget.json');
const HISTORY = join(HOME, '.claude', '.cache', 'ai-budget-history.json');
const LIVE = join(HOME, '.claude', '.cache', 'rate-limits.json');   // written by statusline.mjs
const MODEL_SEEN = join(HOME, '.claude', '.cache', 'model-seen.json'); // written by statusline.mjs
const ULTRACODE_OPTIN = join(HOME, '.claude', '.cache', 'ultracode-optin.json'); // {sessionId: epochMs}
function readModelSeen() { try { return JSON.parse(readFileSync(MODEL_SEEN, 'utf8')); } catch { return null; } }
function withModelNotice(text) {
  const notice = formatModelChangeNotice(readModelSeen()?.flag ?? null);
  return notice ? `${text}\n${notice}` : text;
}

// The statusline's rate_limits sample is fed by every API response, so in a live session
// it is always fresher than the 60 s OAuth poll (which also 429s). Fold it in on every read.
function readStateWithLive(nowMs = Date.now()) {
  let live = null;
  try { live = JSON.parse(readFileSync(LIVE, 'utf8')); } catch { /* no statusline yet */ }
  return mergeLiveRateLimits(readState(), live, nowMs);
}
const HISTORY_MAX = 400;

function readHistory() {
  try {
    const raw = JSON.parse(readFileSync(HISTORY, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw;
  } catch { return []; }
}

function writeHistory(history) {
  try {
    const tmp = HISTORY + '.tmp';
    writeFileSync(tmp, JSON.stringify(history));
    renameSync(tmp, HISTORY);
  } catch { /* never crash refresh */ }
}

// Rate-limit lines from EVERY session touched recently — not just the newest file.
// Concurrent Codex sessions (ChatGPT.app + CLI) report different window instances, so
// the governing snapshot can live in a file that is not the newest by mtime.
// summariseCodexRateLimits() then reports the spread across live windows, not a winner.
//
// Two hazards, both a direct consequence of walking a directory that concurrent Codex
// processes are actively writing and rotating:
//   * A file can vanish between readdirSync naming it and statSync reading it. A throw
//     there must skip that entry, NOT abort the walk — an aborted walk returns [], which
//     silently drops Codex from the budget snapshot entirely.
//   * Session transcripts carry tool output and get large. Only rate-limit lines are
//     ever used, so filter before accumulating rather than holding every line in memory
//     on a hook that runs at SessionStart and before tool calls.
function recentCodexSessionLines(windowMs = 12 * 3600_000) {
  const root = join(HOME, '.codex', 'sessions');
  if (!existsSync(root)) return [];
  const cutoff = Date.now() - windowMs;
  const files = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.endsWith('.jsonl')) continue;
      try { if (statSync(p).mtimeMs >= cutoff) files.push(p); } catch { /* rotated away mid-walk */ }
    }
  };
  walk(root);
  const out = [];
  for (const f of files) {
    try {
      // Streamed: a session file can be hundreds of MB (2026-09-10: four at 420–509 MB).
      for (const l of fileLines(f)) {
        if (l && looksLikeRateLimitLine(l)) out.push(l);
      }
    } catch { /* skip */ }
  }
  return out;
}


async function claudeWindows(nowEpoch) {
  let token = null;
  try {
    const blob = execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    token = JSON.parse(blob)?.claudeAiOauth?.accessToken ?? null;
  } catch { return { kind: 'error' }; }            // not macOS / denied / no item
  if (!token) return { kind: 'error' };
  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 429) {
      return { kind: 'rate_limited', retryAfter: res.headers.get('retry-after') };
    }
    if (!res.ok) return { kind: 'error' };
    return { kind: 'ok', windows: parseClaudeUsageWindows(await res.json(), nowEpoch) };
  } catch { return { kind: 'error' }; }
}

// The Codex model whose admission we actually care about — the one codex-adversary.sh runs,
// which since 2026-10-03 is the newest listed Astra resolved from Codex's own model cache.
// A cheaper model proves nothing: gpt-5.6-luna was served while the general limit read 100%.
function resolveProbeModel() {
  if (process.env.CODEX_PROBE_MODEL) return process.env.CODEX_PROBE_MODEL;
  if (process.env.CODEX_ADVERSARY_MODEL) return process.env.CODEX_ADVERSARY_MODEL;
  try {
    const cachePath = process.env.CODEX_MODELS_CACHE || join(homedir(), '.codex', 'models_cache.json');
    return newestAstraFromCache(JSON.parse(readFileSync(cachePath, 'utf8'))) ?? 'gpt-6-astra';
  } catch { return 'gpt-6-astra'; }
}
const PROBE_MODEL = resolveProbeModel();
const PROBE_TIMEOUT_MS = 30_000;

// refresh() is run by launchd, whose PATH is /usr/bin:/bin:/usr/sbin:/sbin. `codex` lives in
// an nvm bin dir, so a bare execFileSync('codex') throws ENOENT there and the probe reports
// `unknown` forever — while working perfectly when a human tests it in a login shell. Resolve
// the binary explicitly. `dirname(process.execPath)` is the nvm bin dir that holds both node
// and codex, so it self-heals across nvm version bumps.
function resolveCodexBin() {
  const candidates = [
    process.env.CODEX_BIN,
    join(dirname(process.execPath), 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    join(HOME, '.local', 'bin', 'codex'),
    '/Applications/Codex.app/Contents/Resources/codex',
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (existsSync(c)) return c; } catch { /* keep looking */ }
  }
  return null;   // caller reports `unknown`, never `refusing`
}

// Ask Codex the only question its telemetry cannot answer: will you take a new turn?
// One trivial request at the lowest effort. Distinguishes three outcomes, and NEVER reports a
// crash, a timeout, or a missing binary as a refusal — that would stand an agent down on no
// evidence, the exact failure this whole exercise was about.
function probeCodex(nowMs) {
  const bin = resolveCodexBin();
  if (!bin) return { at: nowMs, status: 'unknown', model: PROBE_MODEL, retryAt: null, detail: 'codex-not-found' };
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), 'codex-probe-'));
    // `codex` is a `#!/usr/bin/env node` shim, so resolving its path is not enough: under
    // launchd's PATH the child cannot find `node` and dies with exit 127. Put node's own
    // directory on the child's PATH.
    const nodeDir = dirname(process.execPath);
    execFileSync(bin, [
      'exec', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check',
      '-C', dir, '-m', PROBE_MODEL, '-c', 'model_reasoning_effort=low',
      'Reply with exactly: OK',
    ], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: PROBE_TIMEOUT_MS, encoding: 'utf8',
      env: { ...process.env, PATH: `${nodeDir}:${process.env.PATH ?? ''}` },
    });
    return { at: nowMs, status: 'serving', model: PROBE_MODEL, retryAt: null };
  } catch (e) {
    const out = `${e?.stdout ?? ''}${e?.stderr ?? ''}`;
    if (/usage limit|rate.?limit|\b429\b/i.test(out)) {
      const retryAt = parseCodexRetryAt(out, nowMs);
      return {
        at: nowMs, status: 'refusing', model: PROBE_MODEL, retryAt,
        ...(retryAt ? {} : { detail: String(out).slice(-500) }),
      };
    }
    // ENOENT, timeout (e.signal === 'SIGTERM'), auth failure, anything else: we learned nothing.
    const why = e?.code ?? e?.signal ?? (e?.status != null ? `exit ${e.status}` : null);
    return { at: nowMs, status: 'unknown', model: PROBE_MODEL, retryAt: null, detail: why,
             ...(out.trim() ? { tail: out.trim().slice(-300) } : {}) };
  } finally {
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

// The Cursor bridge helpers (cursor-opinion / cursor-worker) append one JSONL line per call
// to a local ledger. Summarising it here puts "is the Cursor allowance actually being used,
// and is it healthy?" on the same session-start line as Claude and Codex.
function cursorLedgerSummary(nowMs) {
  const ledger = join(HOME, '.local', 'state', 'cursor-bridge', 'usage.jsonl');
  if (!existsSync(ledger)) return null;
  let last = null, calls7 = 0, failed7 = 0, in7 = 0, out7 = 0;
  const cutoff = nowMs - 7 * 86400000;
  try {
    for (const line of readFileSync(ledger, 'utf8').split('\n')) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      last = e;
      const t = Date.parse(e.ts ?? '');
      if (Number.isFinite(t) && t >= cutoff) {
        calls7 += 1;
        if (e.exit !== 0) failed7 += 1;
        in7 += e.input_tokens ?? 0;
        out7 += e.output_tokens ?? 0;
      }
    }
  } catch { return null; }
  if (!last) return null;
  return { lastTs: last.ts ?? null, lastLabel: last.label ?? null, lastModel: last.model ?? null,
           lastOk: last.exit === 0, calls7, failed7, inputTokens7: in7, outputTokens7: out7 };
}

// Reading process.stdin.isTTY instantiates libuv's stream on fd 0 and sets it O_NONBLOCK,
// so readFileSync(0) throws EAGAIN until the host has written AND closed. Swallowing that
// left toolName null and the gate silently allowed everything. Retry briefly, and accept
// only a payload that parses — a partial read must not be mistaken for the whole thing.
function readHookStdin(maxMs = 500) {
  if (process.stdin.isTTY) return null;
  const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no SAB */ } };
  const deadline = Date.now() + maxMs;
  let raw = '';
  for (;;) {
    try { raw += readFileSync(0, 'utf8'); }
    catch (e) { if (e?.code !== 'EAGAIN') break; }
    const t = raw.trim();
    if (t) { try { return JSON.parse(t) ?? null; } catch { /* partial payload */ } }
    if (Date.now() >= deadline) break;
    sleep(10);
  }
  return null;
}

async function refresh() {
  const nowMs = Date.now(), nowEpoch = Math.floor(nowMs / 1000);
  const prevState = readState();
  const codexRL = summariseCodexRateLimits(recentCodexSessionLines(), nowEpoch);
  // refresh() runs every 60s; the probe is throttled, and a believed refusal is not re-tested
  // until the retry time Codex itself named.
  const prevProbe = prevState?.codex?.probe ?? null;
  // A probe of a different model says nothing about the one we now run (e.g. after the default
  // moves to a newer Astra), so a model change always re-probes, whatever the throttle says.
  const modelChanged = (prevProbe?.model ?? null) !== PROBE_MODEL;
  const codexProbe = (modelChanged || shouldProbeCodex(prevProbe, nowMs)) ? probeCodex(nowMs) : prevProbe;
  // Lazy: one transcript in memory at a time, usage lines only (see transcriptUsageLines).
  const claudeSpend = sumClaudeTranscriptTokens(
    transcriptUsageLines(join(HOME, '.claude', 'projects'), nowMs - 8 * 86400000), nowMs);
  // The usage endpoint 429s if polled every 60s (2026-09-10). Back off, and do not
  // treat a 429 as "no windows" — that ages windowsFetchedAt and used to fail-open the gate.
  let freshWin = null;
  let usageRetryAt = prevState?.claude?.usageRetryAt ?? null;
  if (shouldFetchClaudeUsage(prevState, nowMs)) {
    const fetched = await claudeWindows(nowEpoch);
    if (fetched?.kind === 'ok') {
      freshWin = fetched.windows;
      usageRetryAt = null;
    } else if (fetched?.kind === 'rate_limited') {
      usageRetryAt = usageRetryAtFromResponse(429, fetched.retryAfter, nowMs);
    }
  }
  const claudeWin = pickClaudeWindows(freshWin, prevState, nowMs);
  // When the fetch failed the window is carried forward; remember when it was really read.
  const windowsFetchedAt = freshWin ? nowMs : (prevState?.claude?.windowsFetchedAt ?? null);

  const claudeWeeklyPct = claudeWin?.weeklyPct ?? null;
  const claudeWeeklyResetsAt = claudeWin?.weeklyResetsAt ?? null;

  // Maintain history: append only on a FRESH fetch (never on a carried value,
  // which would pollute the trend slope with repeated stale points).
  let history = readHistory();
  if (typeof freshWin?.weeklyPct === 'number') {
    history.push({ t: nowMs, cw: freshWin.weeklyPct });
  }
  // Prune to within TREND_LOOKBACK_MIN (re-use the constant's value directly)
  const lookbackFloor = nowMs - 180 * 60 * 1000;
  history = history.filter(p => p != null && typeof p.t === 'number' && p.t >= lookbackFloor);
  if (history.length > HISTORY_MAX) history = history.slice(history.length - HISTORY_MAX);
  writeHistory(history);

  // Compute trend and embed in claude state
  // The 3-hour slope alone called busy mornings a dry week; a dry verdict must also
  // survive the whole-week pace test (weeklyPaceRunsDry).
  const slopeTrend = projectWeeklyTrend(history, claudeWeeklyPct ?? 0, claudeWeeklyResetsAt, nowMs);
  const weeklyTrend = {
    ...slopeTrend,
    willRunDryBeforeReset: slopeTrend.willRunDryBeforeReset
      && weeklyPaceRunsDry(claudeWeeklyPct, claudeWeeklyResetsAt, nowMs),
  };

  const state = {
    generatedAt: new Date(nowMs).toISOString(),
    claude: (!claudeWin && claudeSpend.linesSeen === 0) ? null : {
      fiveHourPct: claudeWin?.fiveHourPct ?? null,
      weeklyPct: claudeWeeklyPct,
      fiveHourResetsAt: claudeWin?.fiveHourResetsAt ?? null,
      weeklyResetsAt: claudeWeeklyResetsAt,
      resetsAt: claudeWeeklyResetsAt,   // back-compat alias
      windowsFetchedAt,
      usageRetryAt,
      weeklyTrend,
      spentToday: claudeSpend.todayUncached, spent7d: claudeSpend.sevenDayUncached,
    },
    // The probe stands alone: it is meaningful even when the rate-limit telemetry is absent,
    // and it is the only field here that reflects a decision the server actually made.
    codex: (codexRL || codexProbe)
      ? { ...(codexRL ?? {}), probe: codexProbe, spentToday: null, spent7d: null }
      : null,
    cursor: cursorLedgerSummary(nowMs),
  };
  try {
    mkdirSync(join(HOME, '.claude', '.cache'), { recursive: true });
    const tmp = STATE + '.tmp';
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, STATE);
  } catch (e) { /* swallow — never break a session */ }
}

export function readState(path = STATE) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

if (process.argv[1]?.endsWith('ai-budget.mjs')) {
  const cmd = process.argv[2];
  if (cmd === 'refresh') { await refresh().catch(() => {}); }
  else if (cmd === 'read') {
    const nowMs = Date.now();
    const s = readStateWithLive(nowMs);
    if (s) process.stdout.write(formatSnapshot(s, nowMs) + '\n');
    process.stdout.write(withModelNotice(formatPostureContext(computePosture(s, nowMs), nowMs)) + '\n');
  }
  else if (cmd === 'model-ack') {
    // The recheck is done: the current model/version becomes the verified baseline.
    const seen = acknowledgeModel(readModelSeen(), Date.now());
    try {
      mkdirSync(join(HOME, '.claude', '.cache'), { recursive: true });
      const tmp = MODEL_SEEN + '.tmp'; writeFileSync(tmp, JSON.stringify(seen)); renameSync(tmp, MODEL_SEEN);
      process.stdout.write(`Budget dial verified for ${seen.verified?.modelId ?? 'unknown model'} / Claude Code ${seen.verified?.version ?? '?'}` + '\n');
    } catch (e) { process.stderr.write(`model-ack failed: ${e?.message ?? e}\n`); process.exitCode = 1; }
  }
  else if (cmd === 'posture') {
    // UserPromptSubmit hook: the per-prompt dial. additionalContext is seen by Claude only.
    const nowMs = Date.now();
    // Record (or clear) this session's ultracode opt-in: it lasts for the turn the owner asked in.
    try {
      const hook = readHookStdin();
      const sid = hook?.session_id;
      if (sid) {
        let map = {}; try { map = JSON.parse(readFileSync(ULTRACODE_OPTIN, 'utf8')) ?? {}; } catch { /* none yet */ }
        if (promptRequestsUltracode(hook?.prompt)) map[sid] = nowMs; else delete map[sid];
        for (const [k, at] of Object.entries(map)) if (typeof at !== 'number' || nowMs - at > 6 * 3600_000) delete map[k];
        mkdirSync(dirname(ULTRACODE_OPTIN), { recursive: true });
        const tmp = ULTRACODE_OPTIN + '.tmp'; writeFileSync(tmp, JSON.stringify(map)); renameSync(tmp, ULTRACODE_OPTIN);
      }
    } catch { /* never break a prompt */ }
    const text = withModelNotice(formatPostureContext(computePosture(readStateWithLive(nowMs), nowMs), nowMs));
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text },
    }) + '\n');
  }
  else if (cmd === 'if-below') {
    // PreToolUse hook. Claude Code pipes {"tool_name":...} on stdin; Workflow is denied via
    // hookSpecificOutput.permissionDecision when a window is too low to finish a fan-out,
    // Agent/Task is always allowed. Output must be JSON — plain text used to fail closed as
    // "invalid JSON" and block Task/Agent entirely.
    const s = readStateWithLive(); const pct = Number(process.argv[3] ?? 30);
    // The legacy `pct` argument stays advisory (formatIfBelow's weekly note). It must NOT
    // become the 5h hard floor — doing so silently turned an inert 30 into a permission deny.
    const hook = readHookStdin();
    const toolName = hook?.tool_name ?? null;
    const nowMs = Date.now();
    let ownerUltracode = false;
    try {
      const map = JSON.parse(readFileSync(ULTRACODE_OPTIN, 'utf8')) ?? {};
      const sid = hook?.session_id;
      ownerUltracode = ultracodeOptInActive(sid ? { sessionId: sid, at: map[sid] } : null, sid, nowMs);
    } catch { /* no opt-in file */ }
    const { decision, reason } = gateDecision(s, { toolName, ownerUltracode }, nowMs);
    let payload;
    if (decision === 'deny') {
      payload = {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
        systemMessage: reason,
      };
    } else if (reason) {
      payload = {
        permission: 'allow', agent_message: reason, systemMessage: reason,
        hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: reason },
      };
    } else {
      payload = { permission: 'allow' };
    }
    process.stdout.write(JSON.stringify(payload) + '\n');
  }

}
