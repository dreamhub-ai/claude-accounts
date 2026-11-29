# Sourced by seed.sh and bump.sh. Writes <dir>/demo-usage.json: the usage the demo shows.
# Utilization is 0..1 (0.86 = 86% used). A "-reset-in" value is seconds from now.
# write_usage <dir> <work 5-hour utilization>
write_usage() {
  _dir=$1
  _work5=$2
  _tmp=$_dir/.demo-usage.tmp
  cat > "$_tmp" <<JSON
{
  "work": {
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "$_work5",
    "anthropic-ratelimit-unified-5h-reset-in": "9000",
    "anthropic-ratelimit-unified-5h-status": "allowed",
    "anthropic-ratelimit-unified-7d-utilization": "0.40",
    "anthropic-ratelimit-unified-7d-reset-in": "259200",
    "anthropic-ratelimit-unified-7d-status": "allowed"
  },
  "personal": {
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.20",
    "anthropic-ratelimit-unified-5h-reset-in": "14400",
    "anthropic-ratelimit-unified-5h-status": "allowed",
    "anthropic-ratelimit-unified-7d-utilization": "0.35",
    "anthropic-ratelimit-unified-7d-reset-in": "345600",
    "anthropic-ratelimit-unified-7d-status": "allowed"
  },
  "side-project": {
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.55",
    "anthropic-ratelimit-unified-5h-reset-in": "5400",
    "anthropic-ratelimit-unified-5h-status": "allowed",
    "anthropic-ratelimit-unified-7d-utilization": "0.70",
    "anthropic-ratelimit-unified-7d-reset-in": "172800",
    "anthropic-ratelimit-unified-7d-status": "allowed"
  }
}
JSON
  mv -f "$_tmp" "$_dir/demo-usage.json"
}
