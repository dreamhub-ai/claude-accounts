#!/bin/sh
# Raises Work to 95% of its 5-hour room used. The next check (within about 10 seconds)
# crosses the 90% switch point and switches to another account by itself.
# Usage: demo/bump.sh <demo folder>
set -eu
[ $# -eq 1 ] && [ -d "$1" ] || { echo "usage: $0 <demo folder>" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
. "$here/usage.sh"
write_usage "$1" 0.95
echo "Work is now at 95% of its 5-hour limit."
