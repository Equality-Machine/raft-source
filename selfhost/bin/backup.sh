#!/usr/bin/env bash
# Nightly backup (installed as /data/raft/bin/backup.sh; cron): the Postgres dump and the uploads
# volume (attachments). Keeps 14 days. selfhost/README.md「备份和告警」.
# Restore:
#   docker exec -i raft-postgres-1 pg_restore -U postgres -d slock --clean < slock-YYYY-MM-DD.dump
#   docker run --rm -v raft_uploads:/data -v /data/raft/backups:/backup:ro redis:7-alpine \
#     tar -xzf /backup/uploads-YYYY-MM-DD.tar.gz -C /data      (server stopped: rc stop server)
# RisingWave needs no backup: deploy.sh rebuilds it from Postgres (RW_REBUILD=1).
#
# Optional settings, from the environment or else from /data/raft/raft.env (cron passes none):
#   BACKUP_INCLUDE_UPLOADS=0   no uploads tarball (default 1)
#   RAFT_UPLOADS_VOLUME=name   the uploads volume (default raft_uploads: compose project "raft")
#   BACKUP_OFFSITE_RSYNC=dest  afterwards, rsync -az the backup directory there (user@host:/path/)
#   ALERT_WEBHOOK_URL=url      a Feishu group bot webhook: a failed backup posts one line there
set -eEuo pipefail
# The dump is the whole database: owner only (the agent user shares this box).
umask 077
RAFT_HOME=${RAFT_HOME:-/data/raft}
DIR=$RAFT_HOME/backups
# A setting from the environment, else its last KEY=value line in raft.env (read, never sourced), else $2.
setting() {
  local value=${!1:-}
  if [ -z "$value" ] && [ -r "$RAFT_HOME/raft.env" ]; then
    value=$(sed -n "s/^$1=//p" "$RAFT_HOME/raft.env" | tail -n 1 | tr -d "\"'")
  fi
  printf '%s' "${value:-${2:-}}"
}
BACKUP_INCLUDE_UPLOADS=$(setting BACKUP_INCLUDE_UPLOADS 1)
RAFT_UPLOADS_VOLUME=$(setting RAFT_UPLOADS_VOLUME raft_uploads)
BACKUP_OFFSITE_RSYNC=$(setting BACKUP_OFFSITE_RSYNC)
BACKUP_HELPER_IMAGE=$(setting BACKUP_HELPER_IMAGE redis:7-alpine)
ALERT_WEBHOOK_URL=$(setting ALERT_WEBHOOK_URL)

now() { TZ=Asia/Shanghai date '+%F %T'; }

# One line to the Feishu group bot, best effort (kept in step with autodeploy.sh's).
alert() {
  [ -n "$ALERT_WEBHOOK_URL" ] || return 0
  local host text
  host=$(hostname)
  text="[Raft] ${host}: $*"
  text=${text//\\/\\\\}
  text=${text//\"/\\\"}
  curl -fsS --max-time 10 -H 'Content-Type: application/json' \
    -d "{\"msg_type\":\"text\",\"content\":{\"text\":\"$text\"}}" "$ALERT_WEBHOOK_URL" >/dev/null 2>&1 || true
}

# Stop here, saying why in the log and to the group.
fail() {
  trap - ERR
  echo "$(now) backup FAILED: $*" >&2
  alert "nightly backup FAILED: $*; see $RAFT_HOME/state/logs/backup.log"
  exit 1
}
trap 'fail "line $LINENO: $BASH_COMMAND"' ERR

mkdir -p "$DIR"
chmod 700 "$DIR"
day=$(TZ=Asia/Shanghai date +%F)

# 1. Postgres. An empty dump never replaces a good one.
out="$DIR/slock-$day.dump"
docker exec raft-postgres-1 pg_dump -U postgres -Fc slock > "$out.tmp"
if [ ! -s "$out.tmp" ]; then
  rm -f "$out.tmp"
  fail "pg_dump wrote nothing; the last good dump is kept"
fi
mv -f "$out.tmp" "$out"
echo "$(now) backup $(du -h "$out" | cut -f1) $out"

# 2. The uploads volume, read-only, through a throwaway container (an image the box already has:
#    dell3 pulls slowly). The tarball is written by root inside it, so it is handed back to us.
if [ "$BACKUP_INCLUDE_UPLOADS" = 1 ]; then
  if docker volume inspect "$RAFT_UPLOADS_VOLUME" >/dev/null 2>&1; then
    uploads="$DIR/uploads-$day.tar.gz"
    docker run --rm --network none -v "$RAFT_UPLOADS_VOLUME:/data:ro" -v "$DIR:/backup" \
      "$BACKUP_HELPER_IMAGE" sh -c "umask 077 && tar -czf /backup/uploads.tmp -C /data . && chown $(id -u):$(id -g) /backup/uploads.tmp"
    if [ ! -s "$DIR/uploads.tmp" ]; then
      rm -f "$DIR/uploads.tmp"
      fail "the uploads tarball is empty; the last good one is kept"
    fi
    mv -f "$DIR/uploads.tmp" "$uploads"
    echo "$(now) backup $(du -h "$uploads" | cut -f1) $uploads"
  else
    echo "$(now) no volume $RAFT_UPLOADS_VOLUME: uploads not backed up (set RAFT_UPLOADS_VOLUME)" >&2
    alert "backup: no volume $RAFT_UPLOADS_VOLUME, uploads not backed up"
  fi
fi

find "$DIR" \( -name 'slock-*.dump' -o -name 'uploads-*.tar.gz' \) -mtime +14 -delete

# 3. A copy elsewhere, when configured. --delete is left out on purpose: the other side keeps what
#    this box has already pruned, until its own retention removes it.
if [ -n "$BACKUP_OFFSITE_RSYNC" ]; then
  rsync -az --exclude '*.tmp' "$DIR/" "$BACKUP_OFFSITE_RSYNC"
  echo "$(now) synced to $BACKUP_OFFSITE_RSYNC"
fi
