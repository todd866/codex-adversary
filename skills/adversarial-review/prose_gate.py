#!/usr/bin/env python3
"""prose_gate.py: a deterministic reader-cost gate for manuscripts and reports.

Why it exists: LLM review loops on prose only ever ADD text (each finding becomes a
caveat). A graded research report went through that loop and lost marks: its assessors
praised the methods and called the prose "dense, repetitive and overly qualified". No LLM pass flagged it, because the referee prompt was told to ignore how
the text reads. This gate measures reader cost with no LLM in the loop, so it cannot be
talked out of its verdict.

Calibrated 2026-09-25 against two documents with known outcomes:
  FAIL  a graded clinical research report (assessors: "almost unreadable", "repetitive")
  PASS  a philosophy-of-science paper accepted as-is at revision
The owner's calibration record is kept privately, outside this repository.

Usage:
  prose_gate.py DOC [--baseline OLD_DOC] [--max-growth 0.10] [--json]
DOC and OLD_DOC may be .pdf (via pdftotext), .md, .tex or .txt.
Exit 0 = pass, 1 = fail (a threshold breached), 2 = usage error.
"""
import argparse, json, re, subprocess, sys
from pathlib import Path

# Defensive-contrast forms: the "not X, but Y" pre-emption habit.
CONTRAST = [r"\brather than\b", r"\bnot a\b", r"\bnot an\b", r"\bnot the\b",
            r"\bnot only\b", r"\binstead of\b", r"\bnot because\b", r"\bdoes not mean\b",
            r"\bis not\b", r"\bare not\b", r"\bnot yet\b"]
# Qualifiers that soften a claim.
HEDGE = [r"\babout\b", r"\bapproximately\b", r"\bpotentially\b", r"\bpossibl[ey]\b",
         r"\bmay\b", r"\bmight\b", r"\bcould\b", r"\bin principle\b", r"\bappears? to\b",
         r"\bsuggests?\b", r"\blikely\b", r"\bunlikely\b", r"\bbroadly\b", r"\bcaution\w*\b"]
# Caveat vocabulary: limitation talk. The gate asks how many parts of the document
# carry it (whether it is spread everywhere or kept in one home), not whether it exists.
CAVEAT = [r"\bbias\w*\b", r"\boptimis\w*\b", r"\blimitation\w*\b", r"\bin-sample\b",
          r"\bexternal validation\b", r"\binternal (?:assessment|validation)\b",
          r"\btransport\w*\b", r"\bgeneralis\w*\b", r"\bgeneraliz\w*\b",
          r"\bcircular\w*\b", r"\bconfound\w*\b", r"\bnot (?:yet )?established\b",
          r"\bshould not be read\b", r"\bcannot be\b", r"\bunavailable\b"]

# Gating thresholds. Only metrics that SEPARATED the calibration documents gate.
# Calibration 2026-09-25 (references stripped):
#                      words  contrast/k  hedge/k  caveat spread
#   graded report, final (fail)  5556   9.4   6.7   0.9
#   same report, earlier draft   4414   7.2   5.9   0.8
#   accepted paper, revision    10675   3.7   6.9   0.8   (accepted as-is)
#   accepted paper, published   10887   4.6   6.8   0.8
# Contrast density separates (2x). Hedge density and caveat spread do NOT: they are
# reported for information only. Repeated n-gram counts were tried and mostly measured
# topic vocabulary, so they were dropped. Repetition of IDEAS is semantic and needs
# the LLM reader pass (codex-adversary.sh --mode reader). This gate does not replace it.
# The draft -> final growth (+26% on this body measure) would have tripped --baseline at 10%.
# n = 2 labelled outcomes: treat the threshold as provisional and recalibrate on each new
# graded or refereed document (add a row above).
LIMITS = {"contrast_per_k": 8.0}
INFO_ONLY = ("hedge_per_k", "caveat_spread")


def read_text(path: Path) -> str:
    if path.suffix.lower() == ".pdf":
        out = subprocess.run(["pdftotext", "-layout", str(path), "-"],
                             capture_output=True, text=True)
        if out.returncode != 0:
            sys.exit(f"prose_gate: pdftotext failed on {path}: {out.stderr.strip()}")
        return out.stdout
    return path.read_text(errors="replace")


def strip_refs(text: str) -> str:
    """Drop the reference list: citations inflate word counts and hit no pattern."""
    m = re.search(r"\n\s*(References|Bibliography|Works Cited)\s*\n", text)
    return text[: m.start()] if m else text


def count(patterns, text):
    return sum(len(re.findall(p, text, flags=re.I)) for p in patterns)


def measure(text: str) -> dict:
    body = strip_refs(text)
    words = re.findall(r"[A-Za-z][A-Za-z'\-]*", body)
    n = len(words) or 1
    k = n / 1000
    # Caveat spread: split the body into 10 equal chunks and count how many carry
    # at least 2 caveat hits. A document that keeps limitations in one home scores low.
    chunk = max(1, n // 10)
    chunks = [" ".join(words[i:i + chunk]) for i in range(0, n, chunk)][:10]
    spread = sum(1 for c in chunks if count(CAVEAT, c) >= 2) / max(1, len(chunks))
    # Most-repeated caveat terms, to show the writer where the repetition is.
    reps = {}
    for p in CAVEAT:
        for m in re.findall(p, body, flags=re.I):
            reps[m.lower()] = reps.get(m.lower(), 0) + 1
    top = sorted(reps.items(), key=lambda kv: -kv[1])[:6]
    return {
        "words": n,
        "contrast_per_k": round(count(CONTRAST, body) / k, 1),
        "hedge_per_k": round(count(HEDGE, body) / k, 1),
        "caveat_spread": round(spread, 2),
        "top_caveat_terms": top,
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("doc")
    ap.add_argument("--baseline", help="earlier version; fail if the text grew too much")
    ap.add_argument("--max-growth", type=float, default=0.10)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    doc = Path(a.doc)
    if not doc.exists():
        print(f"prose_gate: no such file: {doc}", file=sys.stderr); sys.exit(2)
    m = measure(read_text(doc))
    breaches = [f"{key} {m[key]} > {lim}" for key, lim in LIMITS.items() if m[key] > lim]
    if a.baseline:
        b = measure(read_text(Path(a.baseline)))
        growth = (m["words"] - b["words"]) / max(1, b["words"])
        m["baseline_words"], m["growth"] = b["words"], round(growth, 3)
        if growth > a.max_growth:
            breaches.append(f"growth {growth:+.0%} > {a.max_growth:+.0%} "
                            f"({b['words']} -> {m['words']} words)")
    m["breaches"] = breaches
    if a.json:
        print(json.dumps(m, indent=2))
    else:
        print(f"{doc.name}: {m['words']} words | contrast {m['contrast_per_k']}/k "
              f"(limit {LIMITS['contrast_per_k']}) | info only: hedge {m['hedge_per_k']}/k, "
              f"caveat spread {m['caveat_spread']}")
        print("  most repeated caveat terms:", ", ".join(f"{t}×{c}" for t, c in m["top_caveat_terms"]))
        print("  PASS" if not breaches else "  FAIL: " + "; ".join(breaches))
    sys.exit(1 if breaches else 0)


if __name__ == "__main__":
    main()
