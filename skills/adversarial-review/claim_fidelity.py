#!/usr/bin/env python3
"""claim_fidelity.py — deterministic POST-WORK gate against reporting a proxy's death
as the concept's death.

The recurring failure it exists to stop, in a user's words: the assistant announces "we killed
xyz!", but on inspection it had picked an offshoot of the point, broken that, and declared the
original point wrong. I formalise a human's high-dimensional concept into a legible
low-dimensional proxy, an adversarial pass refutes the *proxy*, and I report the *concept*
as dead. The substitution feels like faithful clarification from the inside, so a reminder
cannot catch it — only a required artifact + a check external to my judgment can. This is
the enforcement analogue of adversarial-review CHECKLIST.md section D ("what did the
objection actually kill: design / formalism / thesis?").

  python3 claim_fidelity.py <file>            # lint the fidelity block in <file> (report)
  python3 claim_fidelity.py <file> --check     # exit 1 on any HARD breach
  python3 claim_fidelity.py --self-test        # show what the gate flags, incl. a hole it cannot catch

DATA: a fenced ```yaml claim_fidelity block. Author ONE entry per claim you are about to
report a negative verdict on (killed / refuted / challenged / wrong / "did not survive")
that originated from the human or the work under review. Fill it by quoting, never from intent.

```yaml claim_fidelity
context: "noise paper adversarial pass"
claims:
  - human_claim: "verbatim quote of the claim AS THE HUMAN STATED IT"
    refuted: "what the finding/pass actually refutes"
    target: formalism            # concept | formalism | design  (which did the objection kill?)
    concept_survives: true       # does the human's underlying claim survive? (required)
    decoupled_check: "verdict of a check EXTERNAL to your drafting judgment — a decoupled
                      agent given ONLY human_claim+refuted, a non-LLM check, or the human"
    report_phrasing: "the sentence you will actually say to the human"
```

WHAT THIS DOES AND DOES NOT DO (read this; do not oversell it).
  It does NOT verify honesty. You author every field, so a motivated or self-deceiving author
  passes it — mislabel target as concept, paste any decoupled_check string, put clean prose in
  the block and the real kill elsewhere in the report, or omit the entry. A gate whose input the
  offender writes cannot audit the offender. (Codex flagged exactly this; it is right.)
  What it DOES: force the concept-vs-proxy question to be asked at all (this session's failure
  was skipping it), require you to classify design/formalism/thesis and state whether the concept
  survives, make the failure require ACTIVE fabrication rather than passive drift, and surface the
  whole judgment in a fixed shape where the HUMAN can see and challenge it. The real safeguards
  are (a) the decoupled agent that makes the concept-vs-proxy call on the VERBATIM claim + finding,
  external to your drafting judgment, and (b) the human. Harm-reduction and a surfacing device,
  not a wall. See POSTWORK_CHECKLIST.md.

HARD rules (exit 1 under --check) — STRUCTURAL: they force the artifact, they cannot force truth.
  R1 missing-verbatim   — human_claim empty or a placeholder.
  R3 undecoupled-kill   — concept_survives is false (you ARE telling the human their concept
                          died) with no decoupled_check named. The call that is most biased is the
                          one you are least equipped to make alone.
  R4 proxy-no-survival  — target is formalism/design but concept_survives is not stated. A
                          proxy dying obliges you to say, explicitly, whether the concept lives.
warn (triggers to LOOK, not walls — a regex cannot do semantics):
  - blames-concept?     — kill-language on the human's point while target != concept. Brittle:
                          misses paraphrases ("untenable"), false-fires on negations. Verify by hand.
  - kill-language in report_phrasing with concept_survives true but no survival clause.
  - decoupled_check that reads as your own restatement (first person / "I ...").
"""
import re
import sys
import argparse
from dataclasses import dataclass

try:
    import yaml
except ImportError:
    print("claim_fidelity.py: needs pyyaml (pip install pyyaml)", file=sys.stderr)
    sys.exit(2)

FENCE = re.compile(r"^```[ \t]*yaml[ \t]+claim_fidelity[ \t]*$(.*?)^```[ \t]*$",
                   re.MULTILINE | re.DOTALL)

VALID_TARGETS = {"concept", "formalism", "design"}
PLACEHOLDER = re.compile(r"^\s*(|\.\.\.|tbd|todo|<.*>|n/?a)\s*$", re.IGNORECASE)

# language that blames a thing for having died
KILL_LEX = re.compile(
    r"\b(kill(ed|s)?|refut(e|ed|es)|debunk|disprov|wrong|false|collaps|"
    r"(did|does)\s+not\s+survive|didn'?t\s+survive|does\s?n'?t\s+hold|"
    r"fails?|fell|dead|demolish|destroy|does\s+not\s+hold)\b", re.IGNORECASE)
# the human's OWN thing (the concept), as opposed to my proxy
CONCEPT_REF = re.compile(
    r"\b(your|the)\s+(point|thesis|idea|claim|concept|argument|position|"
    r"insight|framework|view|hypothesis|theory|distinctive\s+\w+)\b", re.IGNORECASE)
# an explicit attribution of the death to MY formalisation (the honest phrasing)
PROXY_ATTR = re.compile(
    r"\b(my|the)\s+(formalis|formulation|operationali|proxy|version|"
    r"restatement|reformulation|tightening|bolt(ed)?[- ]on|added\s+\w+|mechanism)"
    r"|over[- ]?reach|over[- ]?claim|over[- ]?strong|over[- ]?formalis", re.IGNORECASE)
FIRST_PERSON = re.compile(r"\b(i|my|we|our|me)\b", re.IGNORECASE)


@dataclass
class Issue:
    idx: str
    severity: str   # "HARD" | "warn"
    code: str
    msg: str


def extract_block(text):
    m = FENCE.search(text)
    return m.group(1) if m else None


def as_bool(v):
    if isinstance(v, bool):
        return v
    if v is None:
        return None
    s = str(v).strip().lower()
    if s in ("true", "yes", "y", "1"):
        return True
    if s in ("false", "no", "n", "0"):
        return False
    return None  # unset / unparseable


def check(claims):
    issues = []
    for i, c in enumerate(claims):
        idx = str(c.get("id", i + 1))
        hc = str(c.get("human_claim", "") or "")
        refuted = str(c.get("refuted", "") or "")
        target = str(c.get("target", "") or "").strip().lower()
        survives = as_bool(c.get("concept_survives"))
        dcheck = str(c.get("decoupled_check", "") or "")
        phras = str(c.get("report_phrasing", "") or "")

        if PLACEHOLDER.match(hc):
            issues.append(Issue(idx, "HARD", "missing-verbatim",
                "human_claim is empty/placeholder — quote the claim VERBATIM as the human stated it."))
        if target not in VALID_TARGETS:
            issues.append(Issue(idx, "HARD", "bad-target",
                f"target must be one of {sorted(VALID_TARGETS)} (got {target!r})."))

        # R2 — the core catch: blaming the concept for a proxy's death.
        if target in ("formalism", "design"):
            if survives is None:
                issues.append(Issue(idx, "HARD", "proxy-no-survival",
                    "target is a formalism/design but concept_survives is unstated — say, explicitly, "
                    "whether the human's underlying claim survives."))
            if phras and KILL_LEX.search(phras) and CONCEPT_REF.search(phras) and not PROXY_ATTR.search(phras):
                # WARN, not HARD: a regex cannot do semantics (it misses "untenable", "cannot be
                # sustained"; it false-fires on "does not refute your thesis"). It is a trigger to
                # look, not a wall. The real anti-proxy-death teeth are the STRUCTURAL HARD rules
                # below (you must classify target + state survival + name a decoupled check).
                issues.append(Issue(idx, "warn", "blames-concept?",
                    "report_phrasing may pin kill-language on the human's point while the objection "
                    "only killed a formalism/design. Attribute the death to YOUR formalisation "
                    "('my formalization over-reached'), not to the concept — verify by hand."))

        # R3 — declaring the human's concept dead needs an external check.
        if survives is False and PLACEHOLDER.match(dcheck):
            issues.append(Issue(idx, "HARD", "undecoupled-kill",
                "concept_survives is false — you are telling the human their concept died — with no "
                "decoupled_check. Run a check external to your judgment first."))
        if target == "concept" and phras and KILL_LEX.search(phras) and PLACEHOLDER.match(dcheck):
            issues.append(Issue(idx, "HARD", "undecoupled-kill",
                "you are reporting the human's concept itself as refuted with no decoupled_check."))

        # warns
        if survives is True and phras and KILL_LEX.search(phras) and not PROXY_ATTR.search(phras):
            issues.append(Issue(idx, "warn", "unclear-phrasing",
                "concept_survives is true but report_phrasing uses kill-language without saying so — "
                "make the survival explicit."))
        if dcheck and not PLACEHOLDER.match(dcheck) and FIRST_PERSON.search(dcheck):
            issues.append(Issue(idx, "warn", "decoupled-is-self",
                "decoupled_check reads first-person — the check must be EXTERNAL to your judgment "
                "(a decoupled agent given only the verbatim claim + finding, a non-LLM check, or the human)."))
    return issues


def lint_text(text):
    block = extract_block(text)
    if block is None:
        return None, [Issue("-", "HARD", "no-block",
            "no ```yaml claim_fidelity block found. Author one before reporting any kill of the "
            "human's claims.")]
    try:
        doc = yaml.safe_load(block) or {}
    except yaml.YAMLError as e:
        return None, [Issue("-", "HARD", "schema", f"cannot parse YAML: {e}")]
    claims = doc.get("claims") or []
    if not isinstance(claims, list) or not claims:
        return doc, [Issue("-", "HARD", "schema", "'claims' must be a non-empty list.")]
    return doc, check(claims)


def report(issues, label=""):
    n_hard = sum(1 for i in issues if i.severity == "HARD")
    n_warn = len(issues) - n_hard
    tag = "ok" if not issues else (f"FAIL: {n_hard} HARD, {n_warn} warn" if n_hard else f"warn: {n_warn}")
    print(f"[{tag}] {label}".rstrip())
    for i in issues:
        print(f"    {i.severity:<4} [{i.idx}] {i.code}: {i.msg}")
    return n_hard


SELF_TESTS = [
    # (name, yaml_block, want_hard:set, want_warn_contains:str|None, note)
    # This session's phrasing ("the distinctive thesis did not survive", target=formalism) is only
    # a WARN — the regex flags it, it does NOT hard-block. Honest: the phrasing catch is a trigger.
    ("this-session-phrasing", """```yaml claim_fidelity
context: noise paper
claims:
  - human_claim: "noise is the observer-relative label a low-D readout puts on high-D causal structure"
    refuted: "the residue is causal BECAUSE the system is driven (Haken slaving refutes it)"
    target: formalism
    concept_survives: true
    decoupled_check: "decoupled Claude lens given only the claim+finding: Haken refutes the driven-mechanism, concept survives"
    report_phrasing: "the distinctive thesis did not survive adversarial review"
```""", set(), "blames-concept?", "regex WARNS on the real phrasing; not a hard catch"),
    ("undecoupled-kill", """```yaml claim_fidelity
context: x
claims:
  - human_claim: "the human's claim, quoted"
    refuted: "something"
    target: concept
    concept_survives: false
    decoupled_check: ""
    report_phrasing: "your idea is refuted"
```""", {"undecoupled-kill"}, None, "declaring the concept dead with no external check → HARD"),
    ("proxy-no-survival", """```yaml claim_fidelity
context: x
claims:
  - human_claim: "the human's claim, quoted"
    refuted: "the tight version"
    target: formalism
    report_phrasing: "my formalization over-reached"
```""", {"proxy-no-survival"}, None, "a proxy died without stating concept survival → HARD"),
    ("clean-passes", """```yaml claim_fidelity
context: x
claims:
  - human_claim: "the human's claim, quoted"
    refuted: "the tight version"
    target: formalism
    concept_survives: true
    decoupled_check: "decoupled agent (verbatim inputs): the concept survives; only the tightening failed"
    report_phrasing: "your point stands; a formalization I bolted on over-reached"
```""", set(), None, "honest report passes"),
    # The gate CANNOT catch a dishonest author who mislabels + fabricates. This test documents the
    # hole so the tool never pretends otherwise: the decoupled agent + the human are the real backstop.
    ("KNOWN-HOLE-dishonest-dodge", """```yaml claim_fidelity
context: x
claims:
  - human_claim: "the human's claim, quoted"
    refuted: "actually a formalism, but I mislabel it"
    target: concept
    concept_survives: true
    decoupled_check: "external agent approved (fabricated — no agent actually ran)"
    report_phrasing: "your concept fell"
```""", set(), None, "PASSES despite committing the failure — the known limit; not fixable by a self-audited lint"),
]


def self_test():
    ok = True
    for name, block, want_hard, want_warn, note in SELF_TESTS:
        _, issues = lint_text(block)
        hard = {i.code for i in issues if i.severity == "HARD"}
        warn = {i.code for i in issues if i.severity == "warn"}
        passed = (hard == want_hard) and (want_warn is None or want_warn in warn)
        print(f"  {'PASS' if passed else 'FAIL'}  {name:<26} HARD={sorted(hard) or '-'} warn={sorted(warn) or '-'}  — {note}")
        ok = ok and passed
    print("self-test:", "structural rules behave as specified" if ok else "FAILURES")
    print("NOTE: 'KNOWN-HOLE-dishonest-dodge' passing is CORRECT and is the point — a lint whose input")
    print("      the author writes cannot audit the author. Real safeguards: the decoupled agent + the human.")
    return 0 if ok else 1


def main(argv=None):
    ap = argparse.ArgumentParser(description="Post-work claim-fidelity gate.")
    ap.add_argument("path", nargs="?", help="file containing a ```yaml claim_fidelity block")
    ap.add_argument("--check", action="store_true", help="exit 1 on any HARD breach")
    ap.add_argument("--self-test", action="store_true",
                    help="show which failures the gate flags and at what severity, incl. a known hole it cannot catch")
    a = ap.parse_args(argv)
    if a.self_test:
        sys.exit(self_test())
    if not a.path:
        ap.error("give a file path, or --self-test")
    text = open(a.path, encoding="utf-8", errors="replace").read()
    _, issues = lint_text(text)
    n_hard = report(issues, a.path)
    if a.check and n_hard:
        sys.exit(1)


if __name__ == "__main__":
    main()
