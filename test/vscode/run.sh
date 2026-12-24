#!/bin/sh
# Opens a separate VS Code window with a temporary profile; your own setup is not used.
here=$(cd "$(dirname "$0")/../.." && pwd -P)
tmp=$(cd "$(mktemp -d /tmp/crv.XXXX)" && pwd -P)
mkdir "$tmp/project"
i=1; while [ $i -le 30 ]; do echo "const v$i = $i;"; i=$((i + 1)); done > "$tmp/project/app.js"
export CLAUDE_REVIEW_HOME="$tmp/store" CLAUDE_CONFIG_DIR="$tmp/config" REVIEW_LOG="$tmp/log"
touch "$REVIEW_LOG"
code --wait --new-window --user-data-dir "$tmp/data" --extensions-dir "$tmp/ext" --disable-workspace-trust --skip-welcome --skip-release-notes $REVIEW_CODE_ARGS \
  --extensionDevelopmentPath="$here" --extensionTestsPath="$here/test/vscode/index.js" "$tmp/project" > "$tmp/out" 2>&1
cat "$REVIEW_LOG"
if grep -q '^PASS' "$REVIEW_LOG"; then rm -rf "$tmp"; else tail -30 "$tmp/out"; echo "kept $tmp"; exit 1; fi
