---
name: adversarial-review
description: Use when doing any substantive adversarial / red-team / referee / "second set of eyes" / critical-review pass — on code (a diff or PR) OR on prose (a manuscript, a research claim, an argument, a milestone doc). Runs Codex as an independent second model alongside Claude's own review agents, then synthesizes both for diversity of thought. Do NOT use for trivial one-line checks.
---

# Adversarial review with Codex + Claude

An adversarial pass is not "one model's opinion." Run **two models from different
vendors** — your own Claude review agent(s) **and** Codex (via your local Codex CLI) —
then **synthesize** them. They catch different failure modes; agreement raises confidence,
disagreement is where the lead (Claude) decides. (Both are transformer LLMs trained on
overlapping data, so their errors are *correlated*: agreement reduces stochastic misses but
does NOT clear shared blind spots — for anything safety/correctness-critical, add a non-LLM
check.)

## Read `CHECKLIST.md` first

`references/../CHECKLIST.md` (in this skill's directory) is a **15-item checklist derived from failures that
actually occurred** — quantifier errors in bounds, existential-vs-universal mismatches, floors mistaken for
forecasts, experiments that train on their own dependent variable, rivals assigned nulls they'd disown,
misquotes that only `grep` finds, and manuscripts arguing with their own retracted drafts. Run it on any
substantive pass over a theory paper, a bound, or a proposed experiment. Feed the relevant items to Codex as
the `--focus`, and check them yourself against the artifact.

Items 1–8 kill papers. 9–10 kill experiments. 11–14 embarrass. 15 is about running the pass itself
(freeze the bundle; hand over sources; verify every finding with a non-LLM check *before conceding and before
rejecting*; and re-scan for a class of error after fixing one instance, because it recurs).

## The pattern

1. **Identify the artifact** — give every reviewer the exact file path/version and
   relevant sources. Distinguish submitted artifacts from later drafts; do not substitute
   a similarly named project. Choose `--mode diff` for code/changes, `--mode prose` for
   substantive claims, and `--mode reader` for the manuscript's reader experience.
2. **Run Claude's own adversarial review** as you normally would (dispatch lens
   agents, or review directly for small artifacts). Don't skip this — Codex
   *adds* diversity, it doesn't replace your own critique.
3. **In parallel, run Codex** via the wrapper:
   ```bash
   # prose / argument / claim:
   # manuscripts: follow the correctness pass with a reader pass (see "Prose passes" below)
   cat draft.md | ~/.claude/bin/codex-adversary.sh --mode reader
   cat draft.md | ~/.claude/bin/codex-adversary.sh --mode prose \
       --focus "<optional steer, e.g. 'scrutinise the AUC claim and its denominator'>"
   # (defaults to the newest Astra at --effort max; add --effort ultra to opt into fan-out)

   # code / changes (Codex reads the repo + diff itself, read-only):
   ~/.claude/bin/codex-adversary.sh --mode diff --repo "$(pwd)"
   ~/.claude/bin/codex-adversary.sh --mode diff --base main           # vs a base branch
   ```
   Codex is **read-only** — it cannot modify files, so it is safe against any working
   tree. But the reviewed content is **sent to your Codex/model provider**: do not point
   it at secrets, patient/regulated data, or embargoed material.
4. **Synthesize** (below). Never just paste Codex's output — reconcile it.

Prefer running step 2 and step 3 concurrently (a Claude agent + a Bash call to
the wrapper) so the pass doesn't serialize. A clean way is one Workflow with the
Claude lenses as `agent()` stages and one stage that runs the wrapper via Bash.

Large artifacts: the wrapper warns above ~400 KB but does not chunk. For a big diff or
manuscript, split it (by file, by section) and run the pass per chunk — otherwise Codex
may review it only partially, with no error.

## Model and effort

Codex runs the **newest listed Astra** (`gpt-N[.M]-astra`), which the wrapper resolves at run
time from Codex's own model list (`~/.codex/models_cache.json`; `gpt-6-astra` as of 2026-10-03,
fallback `gpt-6-astra`). It logs the resolved slug to stderr and always passes it explicitly
(`-m`). The latest model is a moving target; override with `--model` or
`CODEX_ADVERSARY_MODEL`. Never rely on `~/.codex/config.toml`: other Codex clients (the
ChatGPT.app Codex) rewrite it, so an inherited model makes a review non-reproducible.

Two effort names sit **above** `xhigh`, and they are not the same kind of thing:

- **`max` is a real server effort.** It goes on the wire verbatim (`ReasoningEffort::as_str()`
  is documented "the exact value used on the wire"). It is the deepest reasoning Codex offers.
- **`ultra` is CLI-side only.** `client.rs` maps `Ultra => Max` before the request, so the
  wire sees `max` either way. The *only* thing `ultra` adds is `MultiAgentMode::Proactive`,
  which permits the model to delegate to concurrent subagents — and that mode is granted
  **only when the `multi_agent_v2` feature is enabled**, which ships off.

With that feature off, `ultra` and `max` build **byte-identical requests**. So the wrapper
enables `multi_agent_v2` for the invocation whenever you ask for `ultra`, and **refuses with
exit 6 if it cannot** — `ultra` never silently means `max`.

| Effort | What it is | Use when |
|---|---|---|
| **`max`** | The deepest **server** reasoning; single agent, no fan-out | **The default** for `prose` / `diff` / `advise`. This is what every pass was already getting. |
| **`ultra`** | `max` on the wire, **plus permission to fan out to subagents** | An explicit opt-in for a hard, *divisible* target where you want breadth: a large diff across many files, a long manuscript. Costs more; see below. |
| **`xhigh`** | Extra-high depth | **The default for `judge`.** Batch judging must emit one strict JSON array; extra depth adds output variance exactly where malformed JSON is fatal. |
| **`high`** | Solid depth | **The default for `verify`.** Source-fidelity checking is retrieval, not reasoning — a deeper tier does not make `grep` more accurate. |
| **`medium`** | Everyday depth | Deliberate downgrade under budget pressure, or a large batch where `xhigh` is overkill. |
| **`low`** | Fast, light reasoning | **The default for `scout`.** Recon exists to spend little and hand a downstream agent a target map. (Sol's own `default_reasoning_level` is `low`.) |

**`ultra` is an opt-in, not a standing preference.** Reach for it when the target genuinely
decomposes and breadth is what you lack. Three cautions, all real:

- **`Proactive` means the model is *permitted* to delegate, not that subagents ran.** Never
  report an `ultra` pass as "N agents reviewed it" unless you saw them.
- **Fan-out multiplies tokens** and engages an orchestration layer Codex still marks *under
  development*. More findings is not the same as more true findings.
- **The subagents are the same model**, so their errors correlate. A fan-out that "agrees
  with itself" is weak evidence, not consensus. (Read-only *is* inherited by subagents —
  verified with a write canary — so `ultra` remains safe against your working tree.)

**Luna (`gpt-5.6-luna`) does not support `ultra`.** The CLI accepts `--effort ultra` on Luna
*without erroring*, so a silent downgrade is indistinguishable from a real ultra run — the
wrapper therefore **refuses** the combination rather than let you believe you got delegation
you never got. Use `--effort max` on Luna, or switch to Sol.

## Synthesis contract (the actual value)

Reconcile the two reviews — do not concatenate. **Claude has lead:** you recruited Codex
for diversity of thought, but you are the senior reviewer and you make the call. Codex's
findings are inputs you weigh — never capitulate to them, never rubber-stamp them.

- **Tag each finding by source** — which Claude lens raised it, or Codex.
- **Agreements (both models) → prioritise verification.** Agreement can identify a useful
  lead; source evidence, not the number of agreeing models, establishes the finding.
- **Codex-only findings → adjudicate with your own assessment**: agree / disagree /
  uncertain, with a one-line reason. Never rubber-stamp Codex; never silently drop it.
- **Triage hard for substance.** Codex (like most LLMs in review mode) tends to over-produce
  minor, defensive nits to look thorough. The wrapper's framing suppresses style/lint/cosmetic
  comments — drop any that still slip through, and weight one deep correctness/logic finding
  over a long list of shallow ones. A wall of nitpicks with no real issue means "nothing
  substantive found", not "lots of problems".
- **Factual disagreement on a material point → run ONE rebuttal round (adjudication,
  not persuasion).** Give the other model the specific counter-evidence — paste the repo
  lines that back a claim it called "unverifiable", or your reasoning for dismissing a
  finding — and ask it to **withdraw** (if the evidence genuinely refutes it) or **hold
  and sharpen its reason**. Run at `--effort max`. Evidence flows both ways, but the
  decision is yours. Cap at one round (two for high-stakes). Outcomes:
  - **Withdraws** → resolved; drop it, noting it was triangulated.
  - **Holds and sharpens** → often the real finding (e.g. "the backing exists in the repo,
    but the shipped page doesn't show it" → a transparency gap, not a missing
    justification). Act on it; or if it's material and you genuinely can't adjudicate it,
    put it to the human.
  - **Holds but only repeats** → weak; note the residual and move on.
- **Matters of taste → your call.** Tone, framing, styling, severity, and judgment calls
  where reasonable reviewers differ belong to the lead. Record Codex's dissent in a line,
  decide, move on — don't escalate taste to the human and don't loop on it.
- **Take something to the human only when** it is material AND you genuinely cannot
  adjudicate it yourself — not merely because the two models disagree.
- **Asymmetric veto — guard your own blind spots.** If a Codex finding would, *if true*,
  indicate an error in your OWN prior reasoning or output, do NOT dismiss it on your own
  authority; that is precisely the case you are least equipped to judge. Verify it with a
  non-LLM check (run it, grep it, recompute) or put it to the human — regardless of your
  confidence. Never retire a substantive correctness finding by reclassifying it as "taste."
- **Weigh the sampling asymmetry.** You run several lenses; Codex runs one pass. So "Codex
  didn't raise it" is weak evidence, and "both agree" partly reflects a single low-variance
  sample — don't over-read one Codex pass as a full second opinion.
- **Beware false consensus.** LLMs capitulate when told the other model disagrees, so the
  rebuttal prompt must say plainly: *do not concede merely to agree; withdraw only if the
  new evidence actually refutes the point.* Weight "held-and-sharpened" over
  "withdrew-immediately".
- Hold to a journal-referee / senior-engineer bar — the point is to catch what one
  model alone would miss, not to manufacture consensus.

## Prose passes: findings are not edits (REQUIRED for manuscripts and reports)

A correctness pass and a reader pass answer different questions. Graded feedback on a real
report found both methodological weaknesses and repetition, without establishing how much each
cost. Preserve the exact graded version and distinguish fixes in later drafts.

1. **Triage before editing.** Choose CHANGE-ANALYSIS, CORRECT-CLAIM, STATE-ONCE,
   LETTER-ONLY or NONE according to what resolves the verified finding. A missing
   definition may need text; an acknowledged bias may still need a narrower claim or
   different study. Prefer an in-place correction over another defensive sentence.
2. **One full explanation per limitation.** Retain brief qualifications in the abstract,
   captions and beside claims that otherwise mislead. A distant caveat does not repair
   an overstated headline. Cross-reference the full explanation where useful.
3. **Separate reader needs from optional defences.** Keep operational definitions,
   denominators, sampling, essential evidence and material limitations in the manuscript.
   Put optional reviewer answers in an existing response note or letter when useful;
   do not create a response file for every pass or hide an unresolved defect there.
4. **Read the corrected draft cold.** Run `--mode reader` with the intended audience in
   view. A clinician/editor lens should recover the main finding and what it does not
   establish. Cut or merge passages for a concrete reader benefit, with no percentage quota.
5. **Track reader cost.** Compare body and supplementary word counts. Moving duplication
   into appendices is not a reduction. Avoid unnecessary growth, while allowing missing
   evidence or reproducibility details with a recorded reason. Stop when material findings
   are resolved; another approving pass alone adds no evidence.
6. **Check the clinical meaning against the source.** Distinguish test recording from
   test ordering, a single measurement from a full investigation, model inputs from
   examination burden, and apparent/internal/external performance. Match every denominator
   and model comparison. Medians and IQRs do not prove an every-patient claim. Mark questions
   needing clinician judgement or reliability evidence; LLM agreement cannot answer them.
7. **Give missing facts an owner.** Name the question and likely source/collaborator.
   Keep the gap explicit until resolved, and do not assume the owner knows the answer.
   Contacting anyone requires the user's existing or explicit communication authorization.
8. **Treat the prose gate as advisory.** `prose_gate.py` flags defensive-contrast density
   above 8 per 1,000 words and growth over 10% with `--baseline`. The wrapper prints it
   without blocking review. Record the baseline/result if using it as validation, and
   adjudicate flags against meaning. It cannot certify readability, source fidelity or
   scientific validity; its thresholds are provisional.
9. **Calibrate against real outcomes.** Use `calibration/` fixtures when changing a framing.
   `calibration/score_review.py FIXTURE.json <review outputs>` provides a keyword-recall
   diagnostic, not a truth score. Check whether hits are correct and whether essential
   qualifications survive. Preserve graded/submitted artifacts and record later corrections
   separately. Add new outcomes only when they provide useful calibration evidence.

## Post-work gate — before you report a kill (REQUIRED)

Before you tell the human that anything of theirs — a claim, thesis, idea, design, plan — is
**killed / refuted / wrong / "did not survive" / challenged**, run the post-work checklist:
`POSTWORK_CHECKLIST.md`. It exists to stop the single most damaging failure of this whole
pass — **reporting a proxy's death as the concept's death**: you formalise the human's
high-D point into a legible low-D restatement, the pass refutes the *restatement*, and you
report the *point* as dead. It feels like faithful clarification from the inside, so intending
to avoid it does not work.

The gate is deterministic but **not tamper-proof** — you author its inputs, so it cannot verify your
honesty (a motivated author passes it). Its value is forcing the concept-vs-proxy call, making the
failure require active fabrication rather than passive drift, and surfacing the judgment to the human,
who is the real backstop along with the decoupled agent. Author a fenced ` ```yaml claim_fidelity ` block
(one entry per reported kill: the human's claim **verbatim**, what the pass actually refuted,
`target: concept|formalism|design`, `concept_survives`, a `decoupled_check` external to your
own judgment, and your `report_phrasing`) and run:

```
python3 <this-skill-dir>/claim_fidelity.py <file-with-the-block> --check   # exit 1 on HARD breach
```

It HARD-fails when you pin kill-language on the human's point while the objection only killed a
formalism, when you declare a concept dead with no decoupled check, or when a proxy dies without
your stating whether the concept survives. A formalism dying is reported as "my formalization
over-reached," never "your thesis fell" — and check whether the objection **sharpens** the
concept (it usually does). This is `CHECKLIST.md` §D made mandatory; see memory
`dont-report-proxy-death-as-concept-death`.

## Graceful degradation

If the wrapper exits non-zero (Codex missing, unauthed, timeout, empty), **proceed
with the Claude-only review and state plainly that Codex was unavailable** — never
block or fail the pass. Exit codes: `2` = usage error, `3` = Codex not installed,
`4` = Codex failed / empty output, `5` = timed out.

## House policy (moved here from `~/.claude/CLAUDE.md`, 2026-09-07)

These held in the global instructions for every session; they apply whenever this skill runs.

- Codex effort defaults per mode, matching `codex-adversary.sh`: prose/diff/advise=`max`,
  judge=`xhigh`, verify and reader=`high`, scout=`low`. `max` is the deepest server effort
  and sends no fan-out. `ultra` is an opt-in that adds concurrent-subagent delegation;
  do not treat it as the default. Downgrade only for a specific reason — see the effort table above.
- **Codex draws on the ChatGPT subscription — a separate pool from Claude.** So `ultra` is
  cheap in the constrained currency. Ration your *own* agent fan-out, not Codex's effort.
- **Always hand the reviewer the primary sources on disk**, with their paths. A `high`-effort
  Codex holding the sources beats an `ultra`-effort Codex without them, and it is not close.
- **Run `--mode verify` on any pass that produces quotations, attributions, DOIs or numbers.**
  Most citation failures are string mismatches, not reasoning errors: no reasoning tier finds
  them, `grep` does. (Trap: extracted-text files carry NUL bytes, so plain `grep -o` silently
  prints nothing and reads as "quote absent". Use `grep -a`.)
