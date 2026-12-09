#!/usr/bin/env bash
# Nightly Postgres dump (installed as /data/raft/bin/backup.sh; cron). Keeps 14 days.
# Restore: docker exec -i raft-postgres-1 pg_restore -U postgres -d slock --clean < slock-YYYY-MM-DD.dump
# RisingWave needs no backup: deploy.sh rebuilds it from Postgres (RW_REBUILD=1).
set -euo pipefail
# The dump is the whole database: owner only (the agent user shares this box).
umask 077
DIR=${RAFT_HOME:-/data/raft}/backups
mkdir -p "$DIR"
chmod 700 "$DIR"
out="$DIR/slock-$(TZ=Asia/Shanghai date +%F).dump"
docker exec raft-postgres-1 pg_dump -U postgres -Fc slock > "$out.tmp"
mv -f "$out.tmp" "$out"
find "$DIR" -name 'slock-*.dump' -mtime +14 -delete
echo "$(TZ=Asia/Shanghai date '+%F %T') backup $(du -h "$out" | cut -f1) $out"
