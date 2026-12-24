#!/bin/sh
# Snapshots a project into a private Git store. Never touches the project's own Git repo.
#   snapshot.sh begin|end|close   run by Claude Code hooks (JSON on stdin)
#   snapshot.sh tree ROOT         run by the extension; prints a tree id
# As a hook this must stay silent (stdout would reach Claude) and must never block a prompt.
kind=$1
home=${CLAUDE_REVIEW_HOME:-$HOME/.claude-review}
umask 077
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_PREFIX

fail() {
  echo "$1" >&2
  [ "$kind" = tree ] && exit 1
  exit 0
}

payload=
if [ "$kind" = tree ]; then
  root=$2
else
  payload=$(base64 | tr -d '\n')
  root=${CLAUDE_PROJECT_DIR:-$PWD}
fi
root=$(cd "$root" 2>/dev/null && pwd -P) || fail "project folder not found"
real_home=$(cd "$HOME" && pwd -P)
case "$root" in
  / | "$real_home") fail "refusing to snapshot $root" ;;
esac

key=$(printf %s "$root" | git hash-object --stdin) || fail "git is required"
store=$home/$key
git_dir=$store/git

if [ ! -f "$store/root" ]; then
  mkdir -p "$store" || fail "cannot create $store"
  git init -q --bare "$git_dir" >/dev/null 2>&1 || fail "cannot create snapshot store"
  # Store exact bytes: no line-ending conversion, LFS or other filters.
  mkdir -p "$git_dir/info"
  echo '* -text -filter -ident -working-tree-encoding' > "$git_dir/info/attributes"
  printf %s "$root" > "$store/root"
fi

snapshot() {
  cd "$root" || return 1
  exclude=$store/exclude.$$
  index=$store/index.$$
  {
    printf '%s\n' node_modules/ .venv/ venv/ __pycache__/ .DS_Store .env '.env.*' '!.env.example'
    # Files over 10 MB and nested repositories are not snapshotted.
    find . \( -path ./.git -o -name node_modules -o -name .venv -o -name venv \) -prune -o \
      -name .git -prune -print -o -type f -size +20480 -print 2>/dev/null |
      sed -e 's|/\.git$|/|' -e 's|^\.||' -e 's|[][*?\\]|\\&|g'
  } > "$exclude"
  # -p matters: Git compares file times with the index time to spot quick edits.
  [ -f "$store/index" ] && cp -p "$store/index" "$index"
  GIT_DIR=$git_dir GIT_WORK_TREE=$root GIT_INDEX_FILE=$index
  export GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
  mkdir -p "$git_dir/info" && mv "$exclude" "$git_dir/info/exclude"
  git -c core.autocrlf=false -c core.safecrlf=false -c core.fsmonitor=false \
    -c advice.addEmbeddedRepo=false add -A --ignore-errors . >/dev/null 2>"$store/last-error"
  if [ $? -ge 128 ] && [ -s "$store/last-error" ]; then rm -f "$index" "$index.lock"; return 1; fi
  tree=$(git write-tree 2>/dev/null) || { rm -f "$index"; return 1; }
  mv "$index" "$store/index"
}

tree=-
if [ "$kind" != close ]; then
  snapshot || fail "snapshot failed: $(cat "$store/last-error" 2>/dev/null)"
fi
if [ "$kind" = tree ]; then
  echo "$tree"
else
  printf '%s %s %s %s\n' "$kind" "$tree" "$(date +%s)" "$payload" >> "$store/events.log"
fi
exit 0
