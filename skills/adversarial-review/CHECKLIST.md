# Adversarial-pass checklist

Derived from failures that actually occurred, not from what sounds thorough. Each item names the check, the
real failure it would have caught, and — where possible — a **non-LLM** way to settle it. Two LLMs agreeing
does not clear a shared blind spot; grep, numerics, and compilation do.

Work top-down. Items 1–8 kill papers. Items 9–14 embarrass them. Item 15 is about the pass itself.

---

## A. Claims with a quantifier or a bound

**1. Per-element or averaged?**
Any inequality of the form "the effect on X is at least B" — ask *which* X. Sums bound averages, not members.
> Caught: `E[Σ_{j≠i}|⟨f_i,f_j⟩|²] ≥ s/D − s/F` was stated per-role `i`. False per-role: give one role its own
> dimension and its spillover is exactly 0 against a claimed floor of 0.8. The frame-potential inequality
> bounds a sum over `i`, hence an average.
> **Then it recurred one level down**, in the corollary, unnoticed. Check every level.

**Non-LLM check:** construct the adversarial member (the isolated one, the zero one, the extreme one) and evaluate.

**2. Existential vs universal — does the bound quantify the way the ontology does?**
If the definition says "*some* intervention isolates the role," a bound on *one stipulated* intervention proves
nothing. You must bound the minimum over the admissible class.
> Caught: the proof fixed the intervention along the role's own encoding direction, conflating three objects
> (encoding direction, intervention displacement, readout covector). The fix — bound `rank R ≤ D`, which holds
> for *every* choice — was strictly stronger and removed the linear-representation assumption entirely.

**3. A floor is not a forecast.**
A rising lower bound does not entail a rising measured quantity. Never let an empirical prediction ride on a
bound without an explicit, defended assumption that the system sits near it.
> Caught: `s=6, D=5` near-collinear → realised spillover 5.00, floor 0.20. `s=10, D=5` tight frame → realised
> 1.00, floor 1.00. **Lower floor, higher interference.**

**4. What attains equality, and does your reading of it follow?**
The equality class is a mathematical fact; the story you tell about it is not.
> Caught: "equality iff tight frame, therefore the equality case *is* reuse." Nine unit vectors at equal angles
> in ℝ² form a tight frame, attain the floor exactly, and *every pair overlaps*. Equality meant optimally spread
> superposition — the opposite of the story.

**Non-LLM check:** build two attaining configurations that differ in the property you're claiming.

**5. Assumption inventory.**
List every assumption the proof consumes. Then check each appears in the statement. Usual suspects: unit norms,
common activation rate, independence, symmetry/PSD, rank or bottleneck structure, linearity, infinitesimal vs
finite perturbation, closure.
> Caught: "equality iff tight frame" silently required `R` symmetric PSD (trace = nuclear norm only then), which
> a real response matrix need not be. And a Jacobian bound was being applied to finite interventions.

**6. Vacuity: where does the claim go empty, and is that the right place?**
A bound that never binds, or binds everywhere, is suspect. A bound that goes vacuous exactly where the phenomenon
disappears is evidence you have the right quantity.
> `s/D − 1` is vacuous exactly when `s ≤ D` — correct, since `s` roles in `D ≥ s` dimensions can be orthogonal
> and cost nothing.

**7. Is the displayed quantity what the prose calls it?**
Mean-over-pairs, mean-over-elements, total, and per-element differ by factors of `s` or `s−1`.
> Caught: "mean squared off-target effect ≥ s/D − 1" is the mean **total** per intervention. The per-ordered-pair
> floor is the smaller `(s/D−1)/(s−1)`.

---

## B. Experiments and falsifiers

**8. Sign check, and: does the design train on its own dependent variable?**
Write the objective. Differentiate the claim.
> Caught: pressure was operationalised as a penalty `λ·S_off` on the *measured* spillover, with the prediction
> that spillover **rises** with `λ`. At two optima, `(λ₂−λ₁)(S₂−S₁) ≤ 0` — raising `λ` *lowers* it. The design
> trained on its outcome and predicted the gradient backwards.
> **Rule:** name the treatment and the outcome explicitly, in those words, before believing a design.

**9. Does the rival actually make the null you assigned it?**
Never hand your opponent a prediction they'd disown. Steelman, then check the paper's own concessions for a
sentence that already contradicts the null you're assigning.
> Caught: "the sparsity account predicts `s` is fixed by the data" — two paragraphs after the paper conceded that
> fixed data do not fix a learned inventory. Both accounts predicted the same trend, so the trend tested nothing.

**10. Circular identification.**
Anything used to *match*, *select*, or *align* units must not also be the measurement.
> Caught: roles matched across models by causal-response fingerprints, then scored on causal off-target response.
> And: a panel restricted to roles both models implement excludes exactly the population through which the
> effect was conjectured to arise — so a flat result would have refuted nothing.

---

## C. The rest of the paper

**11. Residue sweep after every retraction.**
When a quantity dies, `grep` it everywhere. Retracted claims survive in abstracts, section openers, related work,
and figure captions.
> Caught, repeatedly: `F/D` residues; "unit-normalised directions and a common activation rate"; "competence per
> parameter" after the paper had rejected parameters as a denominator; "readability can be moved but not created."

**12. Universal claims vs your own conceded counterexample.**
If the paper concedes an example anywhere, grep for the universal form elsewhere.
> Caught: "no level is at once the variables one can hold and the parts that explain" — while the paper elsewhere
> concedes the lookup table is competent and wholly legible.

**13. Source fidelity — grep, never reason.**
Every direct quotation, every number attributed to a source, every "X proves Y."
> Caught: Elhage et al. never write "more features than there are *directions*" (they write *dimensions*); and a
> "9.6% of the brain's glucose" attributed to Herculano-Houzel appears in that paper only as a macaque table entry
> in g/day. It had been derived and then attributed.
> **Trap:** extracted text carries NUL bytes (plain `grep -o` prints nothing → reads as "absent"), ligatures
> (ﬁ/ﬂ — and some T1-encoded PDFs emit them as control bytes: `\x1c`=fi, `\x1e`=ffi, `\x1d`=fl), and
> hyphenation across line breaks. A line break inside *"preferably the same cat"* produced a **false**
> "epigraph absent." Strip NULs, de-hyphenate `-\s*\n`, fold ligatures, normalise whitespace, then match.

**14. Strawman / draft-history.**
Grep for "an earlier version", "the earlier draft", "as I previously claimed". The reader never saw your drafts;
arguing with them reads as evasion. Pre-empt objections a **referee** will make. Retractions go in the intent
doc, not the manuscript.

---

## D. When an objection seems to kill the thesis

**0. If a valid objection kills the paper, ask what it actually killed.**
This is the first item, not the last, and it is the one that costs the most rounds when skipped. As one
author put it: *"if these things are killing the paper then something in them is wrong."*

A sound objection lands on one of three things, and they are not the same:

| It killed… | Response |
|---|---|
| **the design** | Rebuild it. Nothing is lost. (λ sign inversion; matching on the measured fingerprint.) |
| **the formalisation** | Choose a better formalism. The claim is untouched. (Frame potential → rank bound: the fix was *stronger* and dropped an assumption.) |
| **the thesis** | Rare. Verify it independently before believing it. |

Across three passes on paper 100, **three formalisations died and the thesis never did.** That asymmetry is
data. A formalism that keeps dying is a formalism that does not express the claim, and the correct move is to
find the one that does — not to retreat the claim to whatever the last formalism could carry.

**Ask what premise the objection demands, and supply it.** Do not surrender the claim when the objection
merely requires you to state an assumption.
> "A floor is not a forecast" is true, and I dropped the empirical prediction entirely. All it demanded was a
> premise: under isotropic directions `E[spillover] = (s−1)/D` **exactly** — a forecast, not a bound, rising
> with `s/D`. Anisotropy only raises it further. Both the typical case and the best case rise.

**Check whether the "limitation" is the ontology.** A restriction that looks like a narrow scope may be what
the concept requires.
> Codex: "'every admissible intervention' is obtained by stipulating admissibility narrowly." But a *weight
> edit* affects many roles directly, violating clause (ii) of Woodward's ideal intervention — it changes which
> mechanism exists rather than setting a role's value. Restricting to state interventions is not a narrowing;
> it is what the interventionist criterion *requires*. The objection inverted.

**Check whether the counterexample generalises the theorem instead of breaking it.**
> "A KV cache carries influence across time, so `rank R ≤ D` fails." It does not: with `T` states of dimension
> `D`, effects factor through their direct sum and `rank R ≤ DT`. The bound survives with the dimension of
> whatever causal cut you chose. A wider cut is not a refutation; it is a different `D`.

**The discipline that makes this safe:** you may only invoke this section *after* the non-LLM check confirms
the objection is technically correct. Otherwise it becomes a licence to dismiss. The question is never
"is the objection wrong?" but "**what, exactly, did it prove?**"

**This section is now enforced, not advisory.** Before reporting any kill of the human's claim, run
`POSTWORK_CHECKLIST.md` and its deterministic gate `claim_fidelity.py --check`. The recurring failure it stops:
formalising the human's high-D concept into a legible low-D proxy, letting the pass refute the *proxy*, and
reporting the *concept* dead ("you love saying 'we killed xyz!', then I dig in and you picked a random offshoot
of my point"). A formalism dying → "my formalization over-reached," never "your thesis fell."

---

## E. The pass itself

**15. Process.**
- **Freeze the bundle.** Build it and send it; do not keep editing. Otherwise the reviewer spends its attention
  on residues you already fixed, and you spend yours adjudicating stale findings.
- **Hand over the primary sources, with paths.** A `high`-effort reviewer holding the sources beats an `ultra`
  without them, and it is not close.
- **Verify before conceding, and before rejecting.** Every substantive finding gets a non-LLM check. This cuts
  both ways: it confirmed all of Codex's kills, and it exposed a stale one.
- **A finding that implicates your own prior reasoning is the one you are least equipped to dismiss.** Check it
  externally or escalate; never reclassify it as taste.
- **Watch for repeating your own fix.** The quantifier error was caught, then committed again one level down.
  After fixing a class of error, re-scan for that same class everywhere else.
