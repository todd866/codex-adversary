// Run: node --test ~/.claude/bin/ai-budget.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { transcriptUsageLines, sumClaudeTranscriptTokens, gateDecision,
         formatSnapshot, parseCodexRetryAt, shouldProbeCodex,
         shouldFetchClaudeUsage, usageRetryAtFromResponse,
         acknowledgeModel, noteModelSighting } from '../bin/ai-budget-lib.mjs';

const NOW = Date.UTC(2026, 8, 10, 12, 0, 0);
const SCRIPT = new URL('../bin/ai-budget.mjs', import.meta.url).pathname;

const usageLine = (ts, input, output) =>
  JSON.stringify({ timestamp: ts, message: { usage: { input_tokens: input, output_tokens: output } } });

function freshState(nowMs, over = {}) {
  const nowSec = Math.floor(nowMs / 1000);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    claude: {
      fiveHourPct: 80, weeklyPct: 70,
      fiveHourResetsAt: nowSec + 3 * 3600, weeklyResetsAt: nowSec + 4 * 86400,
      weeklyTrend: null,
      ...over,
    },
    codex: null,
  };
}

function makeTranscriptTree(nowMs) {
  const root = mkdtempSync(join(tmpdir(), 'ai-budget-test-'));
  const proj = join(root, 'proj-a');
  mkdirSync(proj, { recursive: true });
  const iso = new Date(nowMs).toISOString();
  writeFileSync(join(proj, 'fresh.jsonl'), [
    JSON.stringify({ type: 'user', timestamp: iso, text: 'hello' }),
    usageLine(iso, 100, 50),
    JSON.stringify({ type: 'progress', big: 'x'.repeat(1000) }),
  ].join('\n') + '\n');
  const old = join(proj, 'old.jsonl');
  writeFileSync(old, usageLine(iso, 999, 999) + '\n');
  const oldSec = (nowMs - 30 * 86400000) / 1000;
  utimesSync(old, oldSec, oldSec);
  writeFileSync(join(proj, 'notes.txt'), usageLine(iso, 5, 5) + '\n');
  return root;
}

// --- Task 1: the refresher must not hold every transcript line in memory ---------

test('transcriptUsageLines yields only usage lines from .jsonl files touched since the cutoff', () => {
  const nowMs = Date.now();
  const root = makeTranscriptTree(nowMs);
  try {
    const it = transcriptUsageLines(root, nowMs - 8 * 86400000);
    assert.equal(Array.isArray(it), false, 'must be a lazy iterable, not a materialised array');
    assert.equal(typeof it[Symbol.iterator], 'function');
    const lines = [...it];
    assert.equal(lines.length, 1);
    assert.match(lines[0], /"input_tokens":100/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('transcriptUsageLines yields nothing for a missing root', () => {
  assert.deepEqual([...transcriptUsageLines('/nonexistent/ai-budget-root', 0)], []);
});

test('sumClaudeTranscriptTokens consumes a generator and reports how many lines it saw', () => {
  function* gen() {
    yield usageLine(new Date(NOW - 60000).toISOString(), 10, 5);
    yield usageLine(new Date(NOW - 2 * 86400000).toISOString(), 100, 50);
  }
  const r = sumClaudeTranscriptTokens(gen(), NOW);
  assert.equal(r.linesSeen, 2);
  assert.equal(r.todayUncached, 15);
  assert.equal(r.sevenDayUncached, 165);
});

// --- Task 2: the pre-tool gate must read the 5h window and actually deny ----------

test('gateDecision denies Workflow in every posture but FULL — 22% is LEAN, 5% is HOLD', () => {
  // 2026-09-13: the old 10% floor let a fan-out start at 22% and take the rest of the
  // window. Posture decides now; see ai-budget-posture.test.mjs for the tiers.
  const at22 = gateDecision(freshState(NOW, { fiveHourPct: 22 }), { toolName: 'Workflow' }, NOW);
  assert.equal(at22.decision, 'deny');
  assert.match(at22.reason, /LEAN/);
  const at5 = gateDecision(freshState(NOW, { fiveHourPct: 5 }), { toolName: 'Workflow' }, NOW);
  assert.equal(at5.decision, 'deny');
  assert.match(at5.reason, /5h/);
  assert.match(at5.reason, /5%/);
});

test('gateDecision denies even a single Agent once the 5h window is at the reserve (HOLD)', () => {
  const d = gateDecision(freshState(NOW, { fiveHourPct: 5 }), { toolName: 'Agent' }, NOW);
  assert.equal(d.decision, 'deny');
  assert.match(d.reason, /HOLD/);
});

test('gateDecision allows Workflow when both windows are healthy, with no message', () => {
  const d = gateDecision(freshState(NOW), { toolName: 'Workflow', fiveHourFloorPct: 30 }, NOW);
  assert.equal(d.decision, 'allow');
  assert.equal(d.reason, '');
});

test('gateDecision denies Workflow when the weekly window is constraining', () => {
  const d = gateDecision(freshState(NOW, { weeklyPct: 8 }), { toolName: 'Workflow', fiveHourFloorPct: 30 }, NOW);
  assert.equal(d.decision, 'deny');
  assert.match(d.reason, /week/i);
});

test('gateDecision denies Agent when the weekly window is at its hard floor (HOLD)', () => {
  const d = gateDecision(freshState(NOW, { weeklyPct: 8 }), { toolName: 'Agent' }, NOW);
  assert.equal(d.decision, 'deny');
  assert.match(d.reason, /week/i);
});

test('gateDecision treats a stale-but-healthy snapshot as NORMAL: Workflow denied, Agent allowed', () => {
  // Unknown is not healthy. The statusline refreshes the reading on every API response,
  // so a 15-minute-old reading in a live session means the feed is broken, not idle.
  const s = freshState(NOW, { fiveHourPct: 80 });
  s.generatedAt = new Date(NOW - 60 * 60000).toISOString();
  const d = gateDecision(s, { toolName: 'Workflow' }, NOW);
  assert.equal(d.decision, 'deny');
  assert.match(d.reason, /stale/);
  assert.equal(gateDecision(s, { toolName: 'Agent' }, NOW).decision, 'allow');
});

test('gateDecision with no snapshot is NORMAL and says why', () => {
  for (const st of [null, { generatedAt: new Date(NOW).toISOString(), claude: null }]) {
    const d = gateDecision(st, { toolName: 'Workflow' }, NOW);
    assert.equal(d.decision, 'deny');
    assert.match(d.reason, /no budget reading/i);
    assert.equal(gateDecision(st, { toolName: 'Agent' }, NOW).decision, 'allow');
  }
});

test('gateDecision suppresses the 5h deny when that window is about to reset', () => {
  const nowSec = Math.floor(NOW / 1000);
  const d = gateDecision(freshState(NOW, { fiveHourPct: 3, fiveHourResetsAt: nowSec + 5 * 60 }),
    { toolName: 'Workflow' }, NOW);
  assert.equal(d.decision, 'allow');
});

test('gateDecision measures staleness from the window reading, not the snapshot write', () => {
  // pickClaudeWindows carries a window forward for up to 15 min while refresh stamps
  // generatedAt: now, so a fresh-looking snapshot can hold a 40-minute-old reading.
  // A healthy-but-stale reading is NORMAL (Workflow denied, Agent allowed); an empty
  // one stays HOLD (see next test).
  const s = freshState(NOW, { fiveHourPct: 80 });
  s.claude.windowsFetchedAt = NOW - 40 * 60000;
  const d = gateDecision(s, { toolName: 'Workflow' }, NOW);
  assert.equal(d.decision, 'deny');
  assert.match(d.reason, /stale/);
  assert.equal(gateDecision(s, { toolName: 'Agent' }, NOW).decision, 'allow');
});

test('gateDecision keeps denying Workflow when the last 5h reading is empty even if stale', () => {
  // 429 on the usage API ages windowsFetchedAt; failing open here is how a 0%
  // window started another fan-out on 2026-09-10.
  const s = freshState(NOW, { fiveHourPct: 5 });
  s.claude.windowsFetchedAt = NOW - 40 * 60000;
  const d = gateDecision(s, { toolName: 'Workflow' }, NOW);
  assert.equal(d.decision, 'deny');
  assert.match(d.reason, /5h/);
});

test('gateDecision keeps denying Agent when the last 5h reading is stale-and-empty (HOLD)', () => {
  const s = freshState(NOW, { fiveHourPct: 5 });
  s.claude.windowsFetchedAt = NOW - 40 * 60000;
  const d = gateDecision(s, { toolName: 'Agent' }, NOW);
  assert.equal(d.decision, 'deny');
  assert.match(d.reason, /HOLD/);
});

// --- The hook's stdout contract, end to end through the CLI ------------------------

function runIfBelow(state, toolName) {
  const home = mkdtempSync(join(tmpdir(), 'ai-budget-home-'));
  try {
    mkdirSync(join(home, '.claude', '.cache'), { recursive: true });
    writeFileSync(join(home, '.claude', '.cache', 'ai-budget.json'), JSON.stringify(state));
    const out = execFileSync(process.execPath, [SCRIPT, 'if-below', '30'], {
      env: { ...process.env, HOME: home },
      input: JSON.stringify({ tool_name: toolName, tool_input: {} }),
      encoding: 'utf8',
    });
    return JSON.parse(out.trim().split('\n').pop());
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test('if-below denies a Workflow call through hookSpecificOutput when the 5h window is low', () => {
  const payload = runIfBelow(freshState(Date.now(), { fiveHourPct: 5 }), 'Workflow');
  assert.equal(payload.hookSpecificOutput?.hookEventName, 'PreToolUse');
  assert.equal(payload.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(payload.hookSpecificOutput?.permissionDecisionReason ?? '', /5h/);
});

test('if-below allows an Agent call in LEAN (30%) and carries the cap note as context', () => {
  const payload = runIfBelow(freshState(Date.now(), { fiveHourPct: 30 }), 'Agent');
  assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(payload.hookSpecificOutput?.additionalContext ?? '', /≤ ?2 agents/i);
});

test('if-below denies an Agent call in HOLD (5%)', () => {
  const payload = runIfBelow(freshState(Date.now(), { fiveHourPct: 5 }), 'Agent');
  assert.equal(payload.hookSpecificOutput?.permissionDecision, 'deny');
});

// --- Chunked line reader: the 500 MB Codex session files must never be one JS string ----
import { fileLines } from '../bin/ai-budget-lib.mjs';

function withTempFile(content, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ai-budget-lines-'));
  const p = join(dir, 'f.jsonl');
  writeFileSync(p, content);
  try { return fn(p); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('fileLines yields every line intact across chunk boundaries', () => {
  const content = 'alpha\nbravo-charlie\n\ndelta';
  withTempFile(content, (p) => {
    const lines = [...fileLines(p, { chunkBytes: 4 })];
    assert.deepEqual(lines, ['alpha', 'bravo-charlie', '', 'delta']);
  });
});

test('fileLines handles a trailing newline without yielding a phantom last line', () => {
  withTempFile('one\ntwo\n', (p) => {
    assert.deepEqual([...fileLines(p, { chunkBytes: 3 })], ['one', 'two']);
  });
});

test('fileLines keeps multi-byte UTF-8 characters that straddle a chunk boundary', () => {
  withTempFile('a⚠b\nc', (p) => {
    assert.deepEqual([...fileLines(p, { chunkBytes: 2 })], ['a⚠b', 'c']);
  });
});

test('fileLines yields nothing for a missing file', () => {
  assert.deepEqual([...fileLines('/nonexistent/ai-budget/file.jsonl')], []);
});


// --- if-below must not reuse its legacy numeric argument as the hard 5h floor -------

test('if-below ignores its legacy numeric argument: the verdict is posture, and 22% is LEAN', () => {
  // The `30` on the command line is inert. 22% denies because posture is LEAN (≤30%),
  // not because of any floor argument — pass 5 and the answer is the same.
  const payload = runIfBelow(freshState(Date.now(), { fiveHourPct: 22 }), 'Workflow');
  assert.equal(payload.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(payload.hookSpecificOutput?.permissionDecisionReason ?? '', /LEAN/);
  const full = runIfBelow(freshState(Date.now(), { fiveHourPct: 80 }), 'Workflow');
  assert.notEqual(full.hookSpecificOutput?.permissionDecision, 'deny');
});

// --- fileLines: a line spanning many chunks must be correct and not quadratic -------

test('fileLines reassembles a line spanning many chunks', () => {
  const long = 'x'.repeat(50000);
  withTempFile(`head\n${long}\ntail`, (p) => {
    const lines = [...fileLines(p, { chunkBytes: 64 })];
    assert.deepEqual(lines, ['head', long, 'tail']);
  });
});

test('fileLines cost stays near-linear as a single line grows', () => {
  const time = (mb) => {
    const line = 'y'.repeat(mb * 1024 * 1024);
    return withTempFile(line + '\n', (p) => {
      const t = process.hrtime.bigint();
      const out = [...fileLines(p, { chunkBytes: 64 * 1024 })];
      const ms = Number(process.hrtime.bigint() - t) / 1e6;
      assert.equal(out.length, 1);
      return ms;
    });
  };
  const t2 = time(2), t8 = time(8);
  // Quadratic carry grows ~16x for a 4x longer line; linear grows ~4x. Allow generous slack.
  assert.ok(t8 < Math.max(t2, 1) * 9, `8MB line took ${t8.toFixed(0)}ms vs 2MB ${t2.toFixed(0)}ms (quadratic carry?)`);
});

// --- the hook must survive a host that writes stdin late (EAGAIN race) --------------

test('if-below still sees the tool name when the host writes stdin after a delay', async () => {
  const { spawn } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'ai-budget-home-'));
  mkdirSync(join(home, '.claude', '.cache'), { recursive: true });
  writeFileSync(join(home, '.claude', '.cache', 'ai-budget.json'),
    JSON.stringify(freshState(Date.now(), { fiveHourPct: 3 })));
  try {
    const payload = await new Promise((resolve, reject) => {
      const cp = spawn(process.execPath, [SCRIPT, 'if-below', '30'], { env: { ...process.env, HOME: home } });
      let out = '';
      cp.stdout.on('data', (d) => { out += d; });
      cp.on('error', reject);
      cp.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch (e) { reject(e); } });
      setTimeout(() => { cp.stdin.write(JSON.stringify({ tool_name: 'Workflow' })); cp.stdin.end(); }, 120);
    });
    assert.equal(payload.hookSpecificOutput?.permissionDecision, 'deny');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// --- glance must not tell the model to fan out when the 5h window is empty -----------

test('formatSnapshot does not say spend freely when the 5h window is below the Workflow floor', () => {
  const text = formatSnapshot(freshState(NOW, { fiveHourPct: 0 }), NOW);
  assert.equal(/spend freely/i.test(text), false);
  assert.match(text, /5h/);
  assert.match(text, /Workflow|fan-out|Agent/i);
});

test('formatSnapshot says spend freely only when the low 5h window is about to roll over', () => {
  // 22% with hours to run is LEAN, and the glance must not contradict the posture line.
  const hoursLeft = formatSnapshot(freshState(NOW, { fiveHourPct: 22 }), NOW);
  assert.equal(/spend freely/i.test(hoursLeft), false);
  assert.match(hoursLeft, /posture|no Workflow/i);
  const nowSec = Math.floor(NOW / 1000);
  const rollingOver = formatSnapshot(freshState(NOW, { fiveHourPct: 22, fiveHourResetsAt: nowSec + 5 * 60 }), NOW);
  assert.match(rollingOver, /spend freely/i);
});

// --- Codex weekly refusal names a calendar datetime, not just "1:19 PM" ----------

const CODEX_SEPT17 =
  'ERROR: You\'ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 17th, 2026 12:17 PM.';

test('parseCodexRetryAt reads the live Codex calendar form "Sep 17th, 2026 12:17 PM"', () => {
  const at = parseCodexRetryAt(CODEX_SEPT17, NOW);
  assert.equal(typeof at, 'number');
  const d = new Date(at);
  assert.equal(d.getFullYear(), 2026);
  assert.equal(d.getMonth(), 8);     // September
  assert.equal(d.getDate(), 17);
  assert.equal(d.getHours(), 12);
  assert.equal(d.getMinutes(), 17);
});

test('parseCodexRetryAt still parses a same-day clock time', () => {
  const at = parseCodexRetryAt('try again at 1:19 PM', NOW);
  assert.equal(typeof at, 'number');
  const d = new Date(at);
  assert.equal(d.getHours(), 13);
  assert.equal(d.getMinutes(), 19);
});

test('shouldProbeCodex does not re-probe before the calendar retry', () => {
  const retryAt = parseCodexRetryAt(CODEX_SEPT17, NOW);
  const probe = { at: NOW, status: 'refusing', retryAt };
  assert.equal(shouldProbeCodex(probe, NOW + 10 * 60_000), false);
  assert.equal(shouldProbeCodex(probe, retryAt + 1), true);
});

test('shouldProbeCodex does not re-probe every 10 minutes when the date failed to parse', () => {
  const probe = { at: NOW, status: 'refusing', retryAt: null };
  assert.equal(shouldProbeCodex(probe, NOW + 10 * 60_000), false);
  assert.equal(shouldProbeCodex(probe, NOW + 6 * 3600_000 + 1), true);
});

// --- 429 on the usage API must stop the 60s hammer and keep the last window --------

test('shouldFetchClaudeUsage skips while a backoff retryAt is in the future', () => {
  const s = freshState(NOW);
  s.claude.usageRetryAt = NOW + 5 * 60_000;
  assert.equal(shouldFetchClaudeUsage(s, NOW), false);
  assert.equal(shouldFetchClaudeUsage(s, NOW + 6 * 60_000), true);
});

test('shouldFetchClaudeUsage fetches when there is no backoff', () => {
  assert.equal(shouldFetchClaudeUsage(null, NOW), true);
  assert.equal(shouldFetchClaudeUsage(freshState(NOW), NOW), true);
});

test('usageRetryAtFromResponse uses Retry-After seconds on 429, else 5 minutes', () => {
  assert.equal(usageRetryAtFromResponse(429, '120', NOW), NOW + 120_000);
  assert.equal(usageRetryAtFromResponse(429, null, NOW), NOW + 5 * 60_000);
  assert.equal(usageRetryAtFromResponse(500, '120', NOW), null);
});


test('acknowledgeModel records the version from the FLAG, not the lagging sighting', () => {
  // 2026-09-15: the ack printed "verified for ... 2.1.270" while the CLI was
  // running 2.1.271. `last` is the last SIGHTING and lags behind `flag.to`, so
  // the ack banked the very version it had just been told was stale, cleared
  // the flag, and the identical nag re-fired on the next sighting. modelId
  // already fell back to flag.to; the version did not.
  const seen = {
    verified: { modelId: 'claude-opus-5[1m]', version: '2.1.270', at: 1, also: [] },
    last: { modelId: 'claude-opus-5[1m]', version: '2.1.270' },
    flag: { kind: 'version', from: '2.1.270', to: '2.1.271', at: 2 },
  };
  const out = acknowledgeModel(seen, NOW);
  assert.equal(out.verified.version, '2.1.271', 'must bank the version being acknowledged');
  assert.equal(out.verified.modelId, 'claude-opus-5[1m]');
  assert.equal(out.flag, null);
});

test('acknowledgeModel banks the NEWER of flag.to and the sighting, so the ack cannot re-flag itself', () => {
  // 2026-09-18: the recheck for "2.1.274 → 2.1.275" ran while 2.1.276 was already running.
  // The 2026-09-15 fix takes flag.to (because `last` can LAG), so the ack banked 2.1.275,
  // and the next 2.1.276 sighting re-raised a version flag at once. `last` can also LEAD;
  // the right baseline is whichever is newer.
  const seen = {
    verified: { modelId: 'claude-fable-5-1', version: '2.1.274', at: 1, also: [] },
    last: { modelId: 'claude-fable-5-1', version: '2.1.276' },
    flag: { kind: 'version', from: '2.1.274', to: '2.1.275', at: 2 },
  };
  const out = acknowledgeModel(seen, NOW);
  assert.equal(out.verified.version, '2.1.276');
  assert.equal(noteModelSighting(out, { modelId: 'claude-fable-5-1', version: '2.1.276' }, NOW + 1).flag, null,
    'the version running at ack time must not re-flag');
});

test('acknowledgeModel still takes the sighting version when the flag is a MODEL change', () => {
  // A model flag carries a modelId in flag.to, not a version — the version must
  // keep coming from the sighting or we would write a model id into it.
  const seen = {
    verified: { modelId: 'claude-opus-5', version: '2.1.200', at: 1, also: [] },
    last: { modelId: 'claude-fable-5-1', version: '2.1.271' },
    flag: { kind: 'model', from: 'claude-opus-5', to: 'claude-fable-5-1', at: 2 },
  };
  const out = acknowledgeModel(seen, NOW);
  assert.equal(out.verified.version, '2.1.271');
  assert.equal(out.verified.modelId, 'claude-fable-5-1');
  assert.ok(out.verified.also.includes('claude-opus-5'), 'previously verified model stays verified');
});

test('newestAstraFromCache picks the highest visible Astra and ignores hidden ones', async () => {
  const { newestAstraFromCache } = await import('../bin/ai-budget-lib.mjs');
  const cache = { models: [
    { slug: 'gpt-6-astra', visibility: 'list' }, { slug: 'gpt-6.1-astra', visibility: 'list' },
    { slug: 'gpt-6.2-astra', visibility: 'hide' }, { slug: 'gpt-5.6-sol', visibility: 'list' },
    { slug: 'gpt-6.10-astra', visibility: 'list' } ] };
  assert.equal(newestAstraFromCache(cache), 'gpt-6.10-astra');
  assert.equal(newestAstraFromCache({ models: [{ slug: 'gpt-5.6-sol', visibility: 'list' }] }), null);
  assert.equal(newestAstraFromCache(null), null);
});
