#!/bin/bash
# Records docs/demo.gif with mock data. Needs tmux, asciinema and agg (brew install tmux asciinema agg).
# Everything runs on private tmux servers ("acdemo", "rec") and a throwaway demo folder:
# no real account, keychain item or login file is used.
set -eu
R=$(cd "$(dirname "$0")/.." && pwd)
W=$(mktemp -d)
D=$("$R/demo/seed.sh" "$W/home")
# A fixed, empty folder: Claude Code asks once whether to trust a new folder.
CWD=/tmp/claude-accounts-demo-cwd
mkdir -p "$CWD"
T="tmux -L acdemo"
$T kill-server 2>/dev/null || true
tmux -L rec kill-server 2>/dev/null || true
$T -f /dev/null new-session -d -s d -x 160 -y 46 -c "$CWD" \
  "env CLAUDE_ACCOUNTS_DEMO=$D CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude --setting-sources project,local --plugin-dir $R"
$T set -g status off >/dev/null
$T set -g window-size latest >/dev/null
sleep 8
if $T capture-pane -t d -p | grep -q "trust this folder"; then
  $T send-keys -t d Down; sleep 0.3; $T send-keys -t d Enter; sleep 8
fi
tmux -L rec -f /dev/null new-session -d -s r -x 160 -y 46 \
  "asciinema rec --overwrite -q --cols 160 --rows 46 -c 'tmux -L acdemo attach -t d' $W/demo.cast"
sleep 2
click() { # click on the first place where the text $1 shows
  local pos
  # perl counts characters, not bytes (the screen has wide symbols such as ● and ○)
  pos=$($T capture-pane -t d -p | T_="$1" perl -CSA -ne 'BEGIN{$t=$ENV{T_}; utf8::decode($t)} $i=index($_,$t); if($i>=0){print $i+3, " ", $.; exit}')
  [ -n "$pos" ] || { echo "not found: $1" >&2; return 1; }
  set -- $pos
  $T send-keys -t d -l $'\e[<0;'"$1;$2"'M'; sleep 0.1; $T send-keys -t d -l $'\e[<0;'"$1;$2"'m'
}
sleep 2.5
for c in / a c c o u n t s; do $T send-keys -t d -l "$c"; sleep 0.12; done
sleep 0.6; $T send-keys -t d Enter
sleep 6
"$R/demo/bump.sh" "$D" >/dev/null
for _ in $(seq 1 70); do sleep 1; $T capture-pane -t d -p | grep -q "Undo: back to Work" && break; done
sleep 4; click "Undo: back to Work"
sleep 4; click "○ Settings"
sleep 4; click "○ Overview"
sleep 3
$T detach-client 2>/dev/null || true
sleep 2
$T kill-server 2>/dev/null || true
agg --idle-time-limit 1.5 --font-size 14 --theme monokai --last-frame-duration 3 "$W/demo.cast" "$R/docs/demo.gif"
rm -rf "$W"
echo "$R/docs/demo.gif"
