#!/usr/bin/env bash
# Run by cron on dell3 every 2 minutes (installed as /data/raft/bin/autodeploy.sh).
# When origin/main has moved, check it out and run that commit's selfhost/bin/deploy.sh.
# A commit whose deploy failed is not retried; push a fix, or rerun deploy.sh by hand.
# With ALERT_WEBHOOK_URL in raft.env (a Feishu group bot webhook), a failed deploy posts one line to
# that group, and the next good deploy says it recovered (selfhost/README.md「备份和告警」).
set -uo pipefail

RAFT_HOME=${RAFT_HOME:-/data/raft}
SRC=$RAFT_HOME/src
STATE=$RAFT_HOME/state
LOGS=$STATE/logs
BRANCH=${RAFT_DEPLOY_BRANCH:-main}
mkdir -p "$LOGS"

exec 9>"$STATE/deploy.lock"
flock -n 9 || exit 0
export RAFT_DEPLOY_LOCKED=1

note() { echo "$(TZ=Asia/Shanghai date '+%F %T') $*" >> "$LOGS/autodeploy.log"; }

ALERT_WEBHOOK_URL=${ALERT_WEBHOOK_URL:-}
if [ -z "$ALERT_WEBHOOK_URL" ] && [ -r "$RAFT_HOME/raft.env" ]; then
  ALERT_WEBHOOK_URL=$(sed -n 's/^ALERT_WEBHOOK_URL=//p' "$RAFT_HOME/raft.env" | tail -n 1 | tr -d "\"'")
fi
# One line to the Feishu group bot, best effort: it never fails this script (kept in step with backup.sh's).
alert() {
  [ -n "$ALERT_WEBHOOK_URL" ] || return 0
  local host text
  host=$(hostname)
  text="[Raft] ${host}: $*"
  text=$(printf '%s' "$text" | tr '\t\r\n' '   ' | cut -c1-600)
  text=${text//\\/\\\\}
  text=${text//\"/\\\"}
  curl -fsS --max-time 10 -H 'Content-Type: application/json' \
    -d "{\"msg_type\":\"text\",\"content\":{\"text\":\"$text\"}}" "$ALERT_WEBHOOK_URL" >/dev/null 2>&1 || true
}

if ! timeout 900 git -C "$SRC" fetch --quiet --prune origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"; then
  note "git fetch failed"
  exit 0
fi
target=$(git -C "$SRC" rev-parse "origin/$BRANCH")
[ "$target" = "$(cat "$STATE/deployed_sha" 2>/dev/null)" ] && exit 0
[ "$target" = "$(cat "$STATE/failed_sha" 2>/dev/null)" ] && exit 0

note "origin/$BRANCH is $target, deploying"
git -C "$SRC" checkout --quiet --force --detach "$target"
git -C "$SRC" clean -fdxq
log="$LOGS/deploy-$(TZ=Asia/Shanghai date +%Y%m%d-%H%M%S)-${target:0:12}.log"
ln -sfn "$log" "$LOGS/latest.log"
# Run the target commit's own deploy script, from a copy (the checkout may change under it later).
cp "$SRC/selfhost/bin/deploy.sh" "$STATE/deploy.run.sh"
# Alerted once per commit (alerted_sha), even when a failure leaves no failed_sha and is retried.
alerted=$(cat "$STATE/alerted_sha" 2>/dev/null || true)
if bash "$STATE/deploy.run.sh" > "$log" 2>&1; then
  note "deployed $target"
  if [ -n "$alerted" ]; then
    alert "deployed ${target:0:12}; the failed deploy of ${alerted:0:12} is behind us"
    rm -f "$STATE/alerted_sha"
  fi
else
  note "deploy of $target FAILED, see $log"
  if [ "$alerted" != "$target" ]; then
    reason=$(grep 'FAILED (exit' "$log" 2>/dev/null | tail -n 1)
    alert "deploy of ${target:0:12} FAILED: ${reason:-$(tail -n 1 "$log" 2>/dev/null)}. Log: $log"
    echo "$target" > "$STATE/alerted_sha"
  fi
fi
find "$LOGS" -name 'deploy-*.log' -mtime +30 -delete 2>/dev/null || true
