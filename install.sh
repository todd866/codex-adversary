#!/usr/bin/env bash
# Install the Codex adversarial-review setup into ~/.claude.
#   - copies the wrapper, skill (stamped as ours), and slash command
#   - appends/UPGRADES the auto-trigger directive in ~/.claude/CLAUDE.md (paired markers)
# Override the target with  CLAUDE_HOME=/path ./install.sh
# Set  FORCE=1  to overwrite a pre-existing adversarial-review skill that isn't ours.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="${CLAUDE_HOME:-$HOME/.claude}"
STAMP=".codex-adversary"                       # ownership marker inside the skill dir
MARK_START="<!-- codex-adversary:directive START -->"
MARK_END="<!-- codex-adversary:directive END -->"

# Show the real target — it may be a symlink (e.g. a dotfiles repo).
RESOLVED="$DEST"
command -v realpath >/dev/null 2>&1 && RESOLVED="$(realpath "$DEST" 2>/dev/null || echo "$DEST")"
[ "$RESOLVED" = "$DEST" ] && echo "Installing into: $DEST" || echo "Installing into: $DEST (resolves to $RESOLVED)"

CODEX_OK=1
if ! command -v codex >/dev/null 2>&1; then
  CODEX_OK=0
  echo "WARNING: the 'codex' CLI is not on your PATH — install it and run 'codex login':"
  echo "  https://github.com/openai/codex"
  echo
fi

mkdir -p "$DEST/bin" "$DEST/skills" "$DEST/commands"

cp "$SRC/bin/codex-adversary.sh" "$DEST/bin/"
chmod +x "$DEST/bin/codex-adversary.sh"

# --- ai-budget: reader/service ---
cp "$SRC/bin/ai-budget.mjs" "$SRC/bin/ai-budget-lib.mjs" "$DEST/bin/"
if [ "$(uname)" = "Darwin" ] && command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
  LA="$HOME/Library/LaunchAgents/com.codex-adversary.ai-budget.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  sed -e "s#__NODE__#$NODE_BIN#g" -e "s#__BIN__#$DEST/bin/ai-budget.mjs#g" "$SRC/bin/com.codex-adversary.ai-budget.plist.template" > "$LA"
  launchctl bootout "gui/$(id -u)/com.codex-adversary.ai-budget" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$LA" 2>/dev/null \
    && echo "ai-budget service installed (first refresh may prompt for Keychain access — click Always Allow)." \
    || echo "ai-budget: launchctl bootstrap failed; run 'node $DEST/bin/ai-budget.mjs refresh' manually."
else
  echo "ai-budget: non-macOS or no node — service not installed; readers will show what they can."
fi

# --- merge ai-budget hooks into settings.json (idempotent, JSON-aware) ---
if command -v node >/dev/null 2>&1; then
  node - "$DEST" <<'NODE'
const fs = require('fs'); const path = require('path');
const dest = process.argv[2]; const f = path.join(dest, 'settings.json');
const bin = path.join(dest, 'bin', 'ai-budget.mjs');
let s = {};
if (fs.existsSync(f)) {
  try { s = JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { console.log('ai-budget: settings.json could not be parsed (JSONC or corrupt) — skipping hook merge to avoid data loss.'); process.exit(0); }
}
s.hooks ||= {};
const cmd = (args) => `node "${bin}" ${args}`;

// Desired hooks: SessionStart (once-per-session glance) + PreToolUse for big ops (critical-only).
// NO UserPromptSubmit ai-budget hook — quiet by default.
const want = {
  SessionStart: { match: null,                   command: cmd('read') },
  PreToolUse:   { match: 'Workflow|Agent|Task',  command: cmd('if-below 30') },
};

for (const [event, { match, command }] of Object.entries(want)) {
  s.hooks[event] ||= [];
  const already = s.hooks[event].some(e => JSON.stringify(e).includes('ai-budget.mjs'));
  if (already) continue;
  const entry = { hooks: [{ type: 'command', command }] };
  if (match) entry.matcher = match;
  s.hooks[event].push(entry);
}

// Remove any existing UserPromptSubmit ai-budget hook (keep non-ai-budget hooks).
if (s.hooks.UserPromptSubmit) {
  s.hooks.UserPromptSubmit = s.hooks.UserPromptSubmit.filter(
    e => !JSON.stringify(e).includes('ai-budget.mjs')
  );
  if (s.hooks.UserPromptSubmit.length === 0) delete s.hooks.UserPromptSubmit;
}

fs.writeFileSync(f, JSON.stringify(s, null, 2) + '\n');
console.log('ai-budget hooks merged into', f);
NODE
else
  echo "ai-budget: node not found — skipping settings.json hook merge."
fi

# --- skills: never silently clobber a foreign same-named skill -------------------
for src_skill in "$SRC"/skills/*/; do
  name="$(basename "$src_skill")"
  dst="$DEST/skills/$name"
  if [ -d "$dst" ] && [ ! -f "$dst/$STAMP" ]; then
    if [ "${FORCE:-0}" = "1" ]; then
      echo "Note: overwriting a pre-existing (non-ours) '$name' skill (FORCE=1)."
    else
      bak="$dst.bak-$(date +%Y%m%d%H%M%S)"
      mv "$dst" "$bak"
      echo "Note: found a '$name' skill without our stamp — moved it to $bak"
    fi
  fi
  # Stage fully, then swap — a mid-copy failure can't leave the skill half-removed
  # (the destructive rm runs only after a successful copy).
  stage="$DEST/skills/.$name.stage.$$"
  rm -rf "$stage"
  cp -R "${src_skill%/}" "$stage"
  date -u +"installed by codex-adversary install.sh on %Y-%m-%dT%H:%M:%SZ" > "$stage/$STAMP"
  # Never lose local edits or additions (personal calibration fixtures, house-policy text):
  # if the installed copy differs from this release, keep it as a dated backup first.
  if [ -d "$dst" ] && ! diff -rq -x "$STAMP" -x "__pycache__" "$dst" "$stage" >/dev/null 2>&1; then
    prev="$dst.prev-$(date +%Y%m%d%H%M%S)"
    cp -R "$dst" "$prev"
    echo "Note: your installed '$name' skill differed from this release — kept a copy at $prev"
  fi
  rm -rf "$dst"
  mv "$stage" "$dst"
done

cp "$SRC"/commands/*.md "$DEST/commands/"
echo "Installed: bin/codex-adversary.sh, skills/* (stamped), commands/*.md → $DEST"

# --- directive: paired markers, upgrade-in-place ---------------------------------
# Idempotency: a marked block is upgraded in place. If the user instead keeps their
# OWN adversarial-review Codex directive (unmarked — e.g. a richer, personalised copy),
# leave it alone and do NOT append a second copy; that double-injection is a bug.
touch "$DEST/CLAUDE.md"
if grep -qF "$MARK_START" "$DEST/CLAUDE.md"; then
  tmp="$(mktemp "${TMPDIR:-/tmp}/claude-md.XXXXXX")"
  awk -v s="$MARK_START" -v e="$MARK_END" '
    $0==s {skip=1; next} skip && $0==e {skip=0; next} !skip {print}
  ' "$DEST/CLAUDE.md" > "$tmp" && mv "$tmp" "$DEST/CLAUDE.md"
  echo "Upgraded the auto-trigger directive in $DEST/CLAUDE.md"
  { printf '\n%s\n' "$MARK_START"; cat "$SRC/CLAUDE-directive.md"; printf '%s\n' "$MARK_END"; } >> "$DEST/CLAUDE.md"
elif grep -qiE '^#{1,6}[[:space:]].*adversarial review.*codex' "$DEST/CLAUDE.md"; then
  echo "Note: an adversarial-review Codex directive already exists in $DEST/CLAUDE.md but is not"
  echo "      wrapped in our markers — leaving it untouched and NOT adding a duplicate."
  echo "      To let the installer manage it, delete that section (or wrap it in the"
  echo "      $MARK_START / $MARK_END markers) and re-run."
else
  echo "Added the auto-trigger directive to $DEST/CLAUDE.md"
  { printf '\n%s\n' "$MARK_START"; cat "$SRC/CLAUDE-directive.md"; printf '%s\n' "$MARK_END"; } >> "$DEST/CLAUDE.md"
fi

echo
if [ "$CODEX_OK" = "1" ]; then
  echo "Done. Start a new Claude Code session to pick up the skill."
  echo "Quick test:  echo 'Claims X because Y.' | $DEST/bin/codex-adversary.sh --mode prose"
else
  echo "Done — but install and 'codex login' before use (see the warning above)."
fi
