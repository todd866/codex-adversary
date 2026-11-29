---
name: budget-aware-allocation
description: Use when a token-budget snapshot shows a rate-limit window getting critically low (the SessionStart / PreToolUse budget hook fired), or before kicking off a large token spend (a big Workflow, a wide Agent fan-out, reading a huge corpus) — to decide whether to proceed lean, defer, or push the heavy work to Codex.
---

# Budget-Aware Allocation

## Overview

Claude and Codex have separate token rate-limit budgets. The `ai-budget` tool injects snapshots at two
points in a session:

- **SessionStart** (`read`): a once-per-session glance at both providers — 5h window, weekly window,
  age — plus the posture line.
- **UserPromptSubmit** (`posture`): the ⚡ posture banner on every prompt (see *Posture* below).
- **PreToolUse** on `Workflow|Agent|Task` (`if-below 30`): a **permission gate**, not a suggestion,
  derived from posture: `Workflow` is denied unless posture is FULL; `Agent`/`Task` are denied in
  HOLD. The legacy `30` argument is advisory for the weekly note; it is not a floor.

## The weekly window is the scarce budget; the 5h window is the fan-out throttle

Running the **weekly** window dry strands you for days. A **5h** window at 0% with hours until
reset is the failure mode that kills a 90-agent Workflow mid-flight and delivers nothing.

`workflowSizeGuideline: small` is **prose**, not a cap. Codex has `agents.max_threads` (set to 3
here). Claude Code does not. Do not compensate for a missing cap by launching a Workflow "because
the guideline is only advisory." If the work needs more than a handful of agents, split it across
single `Agent` calls or wait for the 5h reset.

## Posture: the dial the gate reads (2026-09-13)

Every prompt now carries a one-line **posture** banner (`UserPromptSubmit` → `ai-budget.mjs posture`),
and the status line shows the same tier. Posture is computed from the freshest reading — the
statusline's `rate_limits` (fed by every API response) beats the 60 s OAuth poll — and from the
**5h burn rate**, not just the current percentage. Percentages are REMAINING.

| Tier | 5h window | Week | What it means |
|---|---|---|---|
| **FULL** | > 55% and not burning to the reserve | > 30% | ultracode as configured; workflows allowed |
| **NORMAL** | ≤ 55%, or reading stale / missing | ≤ 30%, or trending dry | single Agents; workflows ≤ 5 agents only — **the gate denies Workflow** |
| **LEAN** | ≤ 30%, or burn projects the 15% reserve before reset | ≤ 20% | no Workflow; ≤ 2 Agents per task; scouts on haiku/sonnet |
| **HOLD** | ≤ 15% (the reserve), or reserve within ~20 min at the current rate | ≤ 12% | no agents at all; do only what is asked |

The worse of the two windows wins. A 5h window resetting within 15 min does not bind. **Unknown is
not healthy**: no reading, or a reading older than 15 min, is NORMAL — never FULL — and a stale
reading that was already empty stays HOLD.

## What the PreToolUse gate actually does

- `Workflow` is **denied** unless posture is FULL.
- `Agent` / `Task` are allowed in FULL / NORMAL / LEAN (LEAN injects the ≤2-agents note) and
  **denied in HOLD**.

Do not launch a Workflow to "beat" a deny. If the banner says LEAN, the correct move is fewer,
cheaper agents now — not the same plan after the reset.

## The sizing check is the effort control

Hooks cannot change effort or model mid-session. What they can do is put the question in front of
every prompt: *trivial → answer directly; bounded → one Agent at most; open-ended → a workflow, and
only in FULL; state the agent count before any fan-out.* On Claude Fable 5.1 and Claude Opus 5.5,
thinking is always on and effort is the only thinking control; this prompt cannot turn thinking down.
The question above is about how many agents to launch, which hooks still cannot set. Answer it
honestly before spending.

## A low 5h window that can still finish work is use-it-or-lose-it

When 5h is below 30% **but at or above 10%**, or the 5h reset is within 15 minutes, remaining
5h budget cannot be saved. Work at normal single-agent scope. Do **not** start a Workflow
that can outlive the window.

When 5h is below 10% and not about to reset: **no Workflow**. Single Agent calls, or wait.

## Trend awareness

The tool tracks a rolling 3-hour history of the weekly percentage. If the slope projects the weekly
reaching 0 before its reset, `willRunDryBeforeReset` is set on the state and:

- The SessionStart glance includes an informational trend note.
- The weekly side of the Workflow gate fires if the weekly is also below 30%.

A flat or rising slope (e.g. just after a reset) suppresses the projection entirely.

## When Codex is refusing

Codex is a separate pool. If the glance says it is REFUSED until a calendar datetime, do not
re-probe it and do not replace it with a Claude Workflow. Use Cursor / local / single-agent Claude.

## When healthy

The hook is silent. Work normally. Still do not spawn a 90-agent Workflow for a one-artefact
review — count worst-case agents before launch; keep a single-artefact review under five.

## Never

- Don't trust a snapshot flagged "⚠ stale" as live **unless** the gate is still denying on the
  last known empty window — that deny is the conservative reading, not a bug.
- Don't launch a Workflow to "beat" a deny or a stale warning.
- If Codex is also constrained, proceed with the smallest scoped action and note the constraint.
- Don't confuse a soon-resetting 5h window (use-it-or-lose-it for **single-agent** work) with a
  genuinely empty 5h window (no fan-out).
