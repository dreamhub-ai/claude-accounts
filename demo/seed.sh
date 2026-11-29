#!/bin/sh
# Makes a demo folder with three mock accounts. Nothing here is a real login or a real key.
# Usage: demo/seed.sh [folder]      (default: a new temporary folder)
# Then start Claude Code with CLAUDE_ACCOUNTS_DEMO=<folder> (see CONTRIBUTING.md).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
. "$here/usage.sh"

case ${1-} in
  '') dir=$(mktemp -d "${TMPDIR:-/tmp}/claude-accounts-demo.XXXXXX") ;;
  /*) dir=$1; mkdir -p "$dir" ;;
  *) echo "The folder must be an absolute path." >&2; exit 2 ;;
esac
case $dir in
  *[!A-Za-z0-9._/-]*) echo "Use a path with letters, digits, dot, dash, underscore and slash only." >&2; exit 2 ;;
esac
umask 077
mkdir -p "$dir/.claude" "$dir/state/vault"
chmod 700 "$dir/state" "$dir/state/vault"

# Work is the signed-in account: Claude's own login file and config file.
cat > "$dir/.claude/.credentials.json" <<'JSON'
{"claudeAiOauth":{"accessToken":"demo-access-1","refreshToken":"demo-refresh-1","expiresAt":4102444800000,"scopes":["user:inference"],"subscriptionType":"max"}}
JSON
cat > "$dir/.claude.json" <<'JSON'
{
  "numStartups": 3,
  "oauthAccount": {
    "accountUuid": "uuid-1",
    "emailAddress": "work@example.com",
    "organizationUuid": "org-1",
    "organizationName": "Work's Organization"
  }
}
JSON

printf '{"version":1,"kind":"file"}' > "$dir/state/store-kind.json"

cat > "$dir/state/vault/work.json" <<'JSON'
{"version":1,"pieces":{"claudeAiOauth":"{\"accessToken\":\"demo-access-1\",\"refreshToken\":\"demo-refresh-1\",\"expiresAt\":4102444800000,\"scopes\":[\"user:inference\"],\"subscriptionType\":\"max\"}","oauthAccount":"{\"accountUuid\":\"uuid-1\",\"emailAddress\":\"work@example.com\",\"organizationUuid\":\"org-1\",\"organizationName\":\"Work's Organization\"}","setupToken":"{\"token\":\"demo-not-a-real-token-1\",\"createdAt\":\"2026-11-29T09:00:00Z\",\"expiresAt\":\"2099-01-01T00:00:00Z\"}"}}
JSON
cat > "$dir/state/vault/personal.json" <<'JSON'
{"version":1,"pieces":{"claudeAiOauth":"{\"accessToken\":\"demo-access-2\",\"refreshToken\":\"demo-refresh-2\",\"expiresAt\":4102444800000,\"scopes\":[\"user:inference\"],\"subscriptionType\":\"max\"}","oauthAccount":"{\"accountUuid\":\"uuid-2\",\"emailAddress\":\"me@example.com\",\"organizationUuid\":\"org-2\",\"organizationName\":\"Personal's Organization\"}","setupToken":"{\"token\":\"demo-not-a-real-token-2\",\"createdAt\":\"2026-11-29T09:00:00Z\",\"expiresAt\":\"2099-01-01T00:00:00Z\"}"}}
JSON
cat > "$dir/state/vault/side-project.json" <<'JSON'
{"version":1,"pieces":{"claudeAiOauth":"{\"accessToken\":\"demo-access-3\",\"refreshToken\":\"demo-refresh-3\",\"expiresAt\":4102444800000,\"scopes\":[\"user:inference\"],\"subscriptionType\":\"max\"}","oauthAccount":"{\"accountUuid\":\"uuid-3\",\"emailAddress\":\"side@example.com\",\"organizationUuid\":\"org-3\",\"organizationName\":\"Side project's Organization\"}","setupToken":"{\"token\":\"demo-not-a-real-token-3\",\"createdAt\":\"2026-11-29T09:00:00Z\",\"expiresAt\":\"2099-01-01T00:00:00Z\"}"}}
JSON

cat > "$dir/state/state.json" <<'JSON'
{
  "version": 1,
  "accounts": {
    "work": {
      "accountUuid": "uuid-1", "organizationUuid": "org-1", "email": "work@example.com",
      "organizationName": "Work's Organization", "subscription": "max", "loginKeys": ["claudeAiOauth"],
      "savedAt": "2026-11-29T09:00:00Z", "hasToken": true, "tokenCreatedAt": "2026-11-29T09:00:00Z",
      "tokenExpiresAt": "2099-01-01T00:00:00Z", "fp": "8162037ccfd2723d", "hash": "5765d1818c55ca79",
      "loginExpiresAt": 4102444800000, "order": 0, "autoSwitch": true, "name": "Work"
    },
    "personal": {
      "accountUuid": "uuid-2", "organizationUuid": "org-2", "email": "me@example.com",
      "organizationName": "Personal's Organization", "subscription": "max", "loginKeys": ["claudeAiOauth"],
      "savedAt": "2026-11-29T09:00:00Z", "hasToken": true, "tokenCreatedAt": "2026-11-29T09:00:00Z",
      "tokenExpiresAt": "2099-01-01T00:00:00Z", "fp": "a1de33f516225d9f", "hash": "ab7b82e14c01a42c",
      "loginExpiresAt": 4102444800000, "order": 1, "autoSwitch": true, "name": "Personal"
    },
    "side-project": {
      "accountUuid": "uuid-3", "organizationUuid": "org-3", "email": "side@example.com",
      "organizationName": "Side project's Organization", "subscription": "max", "loginKeys": ["claudeAiOauth"],
      "savedAt": "2026-11-29T09:00:00Z", "hasToken": true, "tokenCreatedAt": "2026-11-29T09:00:00Z",
      "tokenExpiresAt": "2099-01-01T00:00:00Z", "fp": "e1643084c3b54084", "hash": "e22b6be9ec24feef",
      "loginExpiresAt": 4102444800000, "order": 2, "autoSwitch": true, "name": "Side project"
    }
  },
  "probes": {},
  "lastSwitch": null,
  "lastProbeAt": null,
  "blocked": {},
  "pendingKeychainSync": null
}
JSON

write_usage "$dir" 0.86
echo "$dir"
