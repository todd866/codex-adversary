#!/usr/bin/env python3
"""score_review.py: regression-test the review machinery against real graded outcomes.

Each fixture pairs a graded document with the findings its human assessors actually
made. Run the review passes on the document, save their combined output, then score
recall: how many of the humans' findings did the machinery raise?

  score_review.py FIXTURE.json REVIEW_OUTPUT.txt [REVIEW_OUTPUT2.txt ...]

Matching is by regex over the review text. That is a proxy, so read the misses before
trusting the number. A finding counts only if every pattern in its "all" list matches
within one paragraph of the output.

Use: after changing a framing in codex-adversary.sh or a lens prompt, re-run the passes
on each fixture's document and compare recall with the last recorded run (the fixture's
"runs" list). Recall that falls is a regression. Add a fixture whenever a new graded or
refereed outcome arrives. That is how the machinery gets better automatically.
"""
import json, re, sys
from pathlib import Path


def paragraphs(text):
    return [p for p in re.split(r"\n\s*\n", text) if p.strip()]


def main():
    if len(sys.argv) < 3:
        print(__doc__); sys.exit(2)
    fx = json.loads(Path(sys.argv[1]).read_text())
    text = "\n\n".join(Path(p).read_text(errors="replace") for p in sys.argv[2:])
    paras = paragraphs(text)
    hits = 0
    for f in fx["findings"]:
        found = any(all(re.search(pat, para, re.I) for pat in f["all"]) for para in paras)
        hits += found
        print(f"  {'HIT ' if found else 'MISS'} [{f['kind']}] {f['id']}: {f['summary']}")
    n = len(fx["findings"])
    print(f"\n{fx['name']}: recall {hits}/{n} = {hits / n:.0%}")
    for r in fx.get("runs", []):
        print(f"  previous run {r['date']}: {r['recall']} ({r['config']})")


if __name__ == "__main__":
    main()
