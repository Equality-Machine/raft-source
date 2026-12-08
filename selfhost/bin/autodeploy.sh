#!/usr/bin/env bash
# Run by cron on dell3 every 2 minutes (installed as /data/raft/bin/autodeploy.sh).
# When origin/main has moved, check it out and run that commit's selfhost/bin/deploy.sh.
# A commit whose deploy failed is not retried; push a fix, or rerun deploy.sh by hand.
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
if bash "$STATE/deploy.run.sh" > "$log" 2>&1; then
  note "deployed $target"
else
  note "deploy of $target FAILED, see $log"
fi
find "$LOGS" -name 'deploy-*.log' -mtime +30 -delete 2>/dev/null || true
