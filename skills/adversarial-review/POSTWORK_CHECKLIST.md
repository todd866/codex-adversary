# Post-work checklist — run AFTER the work is done, BEFORE reporting conclusions

The point of this checklist is one recurring failure: **reporting a proxy's death as the
concept's death.** You take the human's high-dimensional point, tighten it into a legible
low-dimensional restatement, an adversarial pass refutes the *restatement*, and you tell
the human their *point* is dead. It feels like faithful clarification from the inside, which
is exactly why you cannot catch it by intending to. So this checklist produces a **required
artifact** and hands the judgment to a **check outside your own head.**

Run it whenever a pass, review, or analysis is about to tell the human that something of
theirs (a claim, thesis, idea, design, plan) is **killed / refuted / wrong / "did not
survive" / challenged.** It is the enforcement analogue of `CHECKLIST.md` §D ("what did the
objection actually kill: design / formalism / thesis?").

## The five checks

1. **Quote the target verbatim.** Write the human's claim *in their words*, not your
   restatement. If you cannot find their words, you do not yet know what you are attacking.

2. **Say what the objection actually refuted.** In one line, the specific thing the pass
   killed. Put it next to the verbatim claim.

3. **Classify: concept / formalism / design.** Which did it kill? A *formalism* or *design*
   dying is not the concept dying. "A formalism that keeps dying is one that does not express
   the claim — find the one that does, do not retreat the claim to whatever the last
   formalism could carry" (`CHECKLIST.md` §D).

4. **Decoupled check before any concept-kill.** If you are about to say the human's *concept*
   died (`concept_survives: false`, or `target: concept`), a check **external to your drafting
   judgment** must sign off first: a subagent given ONLY the verbatim claim + the finding
   (not your draft, not your framing), a non-LLM check, or the human. The concept-vs-proxy
   call is the one you are least equipped to make alone, because the substitution presents to
   you as fidelity.

5. **Report shape.** A formalism/design death is reported as *"my formalization over-reached
   — here's which and why, and here's how the objection sharpens your point."* Never as
   *"your thesis fell."* Check whether the objection **sharpens** the concept rather than
   refuting it — it usually does (e.g. Haken slaving refutes "irreducibly high-D" but sharpens
   "the residue is structure the observer discards": slaved modes are determined, not random).

## The gate — a forcing function, not a wall

Author a fenced ` ```yaml claim_fidelity ` block — one entry per reported kill — and run the
deterministic gate. Be clear about what it is: you author its inputs, so it **cannot verify
your honesty** — a motivated author passes it (mislabel `target`, fabricate the
`decoupled_check`, put clean prose in the block and the real kill in the report). Its value is
narrower and real: it forces you to *ask* the concept-vs-proxy question (this session's failure
was skipping it), to classify and state survival, and it **surfaces** the whole judgment where
the human can challenge it. The real safeguards are the decoupled agent (step 4) and the human.
Run:

```
python3 <skill-dir>/claim_fidelity.py <file-with-the-block> --check
```

It HARD-fails on: kill-language pinned to the human's point while the objection only killed a
formalism (`blames-concept`); declaring the concept dead with no decoupled check
(`undecoupled-kill`); a proxy dying without stating whether the concept survives
(`proxy-no-survival`); a missing verbatim claim. Prove it bites with
`python3 claim_fidelity.py --self-test` (it reproduces the real failures, including the
2026-07-15 "the distinctive thesis did not survive" case, and asserts each is caught).

## Also, before the report leaves (the standing non-LLM discipline)

- Every quotation, number, DOI, attribution → confirmed by a **non-LLM** check (grep the
  source with `grep -a`, resolve the DOI, recompute), per `CHECKLIST.md` §13/§15. Two LLMs
  agreeing does not clear a shared blind spot.
- After fixing one instance of an error class, re-scan for the class — it recurs.

See memory `dont-report-proxy-death-as-concept-death`.
