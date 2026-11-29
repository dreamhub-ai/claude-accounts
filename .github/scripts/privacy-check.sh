#!/usr/bin/env bash
# Fails when a tracked file holds personal data, ticket ids or token-like strings.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
self=".github/scripts/privacy-check.sh"
status=0

scan() {
  local label="$1" pattern="$2" filter="${3:-}"
  local out
  out=$(git ls-files -z | xargs -0 grep -InE -e "$pattern" -- 2>/dev/null | grep -v "^$self:" || true)
  if [ -n "$filter" ] && [ -n "$out" ]; then
    out=$(printf '%s\n' "$out" | grep -vE -e "$filter" || true)
  fi
  if [ -n "$out" ]; then
    printf 'PRIVACY: %s\n%s\n' "$label" "$out"
    status=1
  fi
}

scan "macOS home path" '/Us''ers/[A-Za-z]'
scan "Linux home path" '/home/[a-z]'
scan "email address" '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' '@example\.com|@example\.test|noreply'
scan "ticket id" '\b[A-Z]{2,5}-[0-9]{2,5}\b' '(UTF|SHA|ISO|RFC|FAKE|TLS|AES|MIT|HTTP|PEP)-[0-9A-Za-z]*'
scan "token-like string" 'sk-ant-[A-Za-z0-9]' 'FAKE-|sk-ant-(oat|api|ort)[0-9]*-?\.\.\.'

# Authors and committers of every commit are published with the history.
authors=$(git log --format='%an <%ae> / %cn <%ce>' | sort -u | grep -vE 'noreply' || true)
if [ -n "$authors" ]; then
  printf 'PRIVACY: commit author or committer without a noreply address\n%s\n' "$authors"
  status=1
fi

if [ "$status" -ne 0 ]; then
  echo "Privacy check failed." >&2
  exit 1
fi
echo "Privacy check passed."
