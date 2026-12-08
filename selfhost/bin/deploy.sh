#!/usr/bin/env bash
# Deploy the commit checked out in /data/raft/src to the Raft stack on dell3.
#
# Normally started by autodeploy.sh (cron) after main moves. By hand, as the dell3 user:
#   bash /data/raft/src/selfhost/bin/deploy.sh            # deploy what is checked out
#   RW_REBUILD=1 bash /data/raft/src/selfhost/bin/deploy.sh   # also rebuild RisingWave from scratch
#
# Steps: build images (on this host) -> Postgres up -> migrations -> RisingWave rebuild when its
# inputs changed or it is unhealthy -> switch server/web/traefik -> health check through Traefik.
# A failure before the switch leaves the old version serving; a failure after it rolls the
# containers back to the previous images (migrations are forward-only, as upstream's are).
set -Eeuo pipefail

RAFT_HOME=${RAFT_HOME:-/data/raft}
SRC=$RAFT_HOME/src
STATE=$RAFT_HOME/state
SELF=$SRC/selfhost
export RAFT_ENV_FILE=$RAFT_HOME/raft.env
export RAFT_SERVER_ENV_FILE=$RAFT_HOME/server.env
# dell3's current buildx builder is a docker-container one whose results are not loaded into
# the local image store; build with the plain Docker builder.
export BUILDX_BUILDER=default

mkdir -p "$STATE"
if [ "${RAFT_DEPLOY_LOCKED:-}" != 1 ]; then
  exec 9>"$STATE/deploy.lock"
  flock -n 9 || { echo "another deploy is running" >&2; exit 0; }
fi

log() { echo "$(TZ=Asia/Shanghai date '+%F %T') [deploy] $*"; }
compose() { docker compose --project-directory "$SELF" -f "$SELF/compose.yaml" --env-file "$RAFT_ENV_FILE" "$@"; }

set -a
# shellcheck disable=SC1090
. "$RAFT_ENV_FILE"
set +a
: "${RAFT_HOST:?RAFT_HOST missing in $RAFT_ENV_FILE}" "${POSTGRES_PASSWORD:?}"

SHA=$(git -C "$SRC" rev-parse HEAD)
# Images are tagged by the content of what goes into them (the tree minus CI, top-level Markdown
# and selfhost/, apart from this script's Dockerfile rewrite), so a commit that only touches those
# reuses the images already built instead of rebuilding for ~20 minutes on dell3.
RAFT_IMAGE_TAG=$(git -C "$SRC" ls-tree -r HEAD | awk -F '\t' '
  $2 ~ /^(\.github\/|[^\/]+\.md$)/ { next }
  $2 ~ /^selfhost\// && $2 != "selfhost/bin/deploy.sh" { next }
  { print }' | sha256sum | cut -c1-12)
export RAFT_IMAGE_TAG
PREV_SHA=$(cat "$STATE/deployed_sha" 2>/dev/null || true)
PREV_TAG=$(cat "$STATE/deployed_tag" 2>/dev/null || echo "${PREV_SHA:0:12}")
# Same RisingWave image raftdev pins (the version upstream tests the CDC/MV graph against). It is
# used under a local tag, so an image loaded with `docker load` (see README) counts as present.
RW_PINNED=$(sed -n 's|^ *"\(risingwavelabs/risingwave@sha256:[0-9a-f]\{64\}\)";\{0,1\}$|\1|p' "$SRC/scripts/dev/raftdev.ts" | head -1)
[ -n "$RW_PINNED" ] || { echo "cannot find DEFAULT_RISINGWAVE_IMAGE in scripts/dev/raftdev.ts" >&2; exit 1; }
RW_DIGEST=${RW_PINNED##*sha256:}
export RW_IMAGE=raft-selfhost/risingwave:${RW_DIGEST:0:12}
# Package mirrors for the image builds. Defaults suit dell3 (the route abroad is slow); set them
# empty to build with upstream's registries unchanged.
NPM_MIRROR=${RAFT_NPM_MIRROR-https://registry.npmmirror.com}
DEBIAN_MIRROR=${RAFT_DEBIAN_MIRROR-http://mirrors.aliyun.com}
STARTED_AT=$(date -u +%FT%TZ)
SWITCHED=0

status() { # state message
  python3 - "$STATE/status.json" "$1" "$SHA" "$PREV_SHA" "$STARTED_AT" "${2:-}" <<'PY'
import json, sys, datetime, os
path, state, sha, prev, started, message = sys.argv[1:7]
doc = {"state": state, "sha": sha, "previous_sha": prev or None, "started_at": started,
       "updated_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
       "message": message}
tmp = path + ".tmp"
with open(tmp, "w") as f: json.dump(doc, f, indent=1)
os.replace(tmp, path)
PY
}

on_error() {
  local code=$? cmd=$BASH_COMMAND
  trap - ERR
  log "FAILED (exit $code): $cmd"
  if [ "$SWITCHED" = 1 ] && [ -n "$PREV_TAG" ] && [ "$PREV_TAG" != "$RAFT_IMAGE_TAG" ] \
     && docker image inspect "raft-selfhost/server:$PREV_TAG" >/dev/null 2>&1; then
    log "rolling server/web back to $PREV_TAG"
    RAFT_IMAGE_TAG=$PREV_TAG compose up -d --no-deps server web || log "rollback failed too"
  fi
  echo "$SHA" > "$STATE/failed_sha"
  status failed "exit $code: $cmd"
  exit "$code"
}
trap on_error ERR

log "deploying ${SHA} as images ${RAFT_IMAGE_TAG} (previous: ${PREV_SHA:-none})"
status building "building images"

# ---- 1. images --------------------------------------------------------------------------
# Upstream's Dockerfile, plus (when mirrors are set) two lines after each node stage's FROM that
# point corepack, pnpm and apt at the mirrors. The lockfile's integrity hashes still apply.
dockerfile() {
  local src=$SRC/packages/$1/Dockerfile out=$STATE/build/$1.Dockerfile
  if [ -z "$NPM_MIRROR" ]; then echo "$src"; return; fi
  mkdir -p "$STATE/build"
  awk -v npm="$NPM_MIRROR" -v deb="$DEBIAN_MIRROR" '
    { print }
    /^FROM node:/ {
      print "ENV COREPACK_NPM_REGISTRY=" npm " PNPM_CONFIG_REGISTRY=" npm
      if (deb != "") print "RUN sed -i \"s|http://deb.debian.org|" deb "|g\" /etc/apt/sources.list.d/debian.sources"
    }' "$src" > "$out"
  grep -q '^ENV COREPACK_NPM_REGISTRY=' "$out" || { echo "no node stage found in $src" >&2; return 1; }
  echo "$out"
}

BUILD_AT=$(date -u +%FT%TZ)
if ! docker image inspect "raft-selfhost/server:$RAFT_IMAGE_TAG" >/dev/null 2>&1; then
  log "building server image"
  server_dockerfile=$(dockerfile server)
  docker buildx build --load --progress plain \
    -f "$server_dockerfile" -t "raft-selfhost/server:$RAFT_IMAGE_TAG" \
    --build-arg "RAFT_RELEASE_SHA=$SHA" --build-arg "RAFT_BUILD_AT=$BUILD_AT" \
    --build-arg RAFT_RELEASE_BRANCH=main \
    --build-arg RAFT_IMAGE_SOURCE=https://github.com/Equality-Machine/raft-source \
    "$SRC"
fi
if ! docker image inspect "raft-selfhost/web:$RAFT_IMAGE_TAG" >/dev/null 2>&1; then
  log "building web image"
  # The web Dockerfile has no build arg for this; Vite reads it from .env.production.local.
  # `production` makes the "add a computer" command carry --server-url https://$RAFT_HOST.
  printf 'VITE_DEPLOYMENT_ENV=production\n' > "$SRC/packages/web/.env.production.local"
  web_dockerfile=$(dockerfile web)
  docker buildx build --load --progress plain \
    -f "$web_dockerfile" -t "raft-selfhost/web:$RAFT_IMAGE_TAG" \
    --build-arg VITE_API_URL= \
    --build-arg "VITE_COMMIT_SHA=$SHA" --build-arg "VITE_BUILD_AT=$BUILD_AT" \
    --build-arg VITE_RELEASE_BRANCH=main --build-arg "VITE_FRONTEND_RELEASE_ID=$RAFT_IMAGE_TAG" \
    "$SRC"
  rm -f "$SRC/packages/web/.env.production.local"
fi
if ! docker image inspect "$RW_IMAGE" >/dev/null 2>&1; then
  log "pulling $RW_PINNED"
  docker pull "$RW_PINNED"
  docker tag "$RW_PINNED" "$RW_IMAGE"
fi

# ---- 2. database ------------------------------------------------------------------------
status migrating "running database migrations"
compose up -d --wait postgres
log "running migrations"
compose run --rm --no-deps -T -v "$SELF/scripts:/selfhost:ro" server \
  node --import @oxc-node/core/register /selfhost/migrate.mjs

# ---- 3. RisingWave ----------------------------------------------------------------------
# RisingWave only holds views derived from Postgres, so it is rebuilt from scratch (upstream's
# local bootstrap) whenever its definitions, the RisingWave image or the Postgres schema change.
RW_HASH=$({
  echo "$RW_PINNED"
  git -C "$SRC" ls-tree -r HEAD -- infra/risingwave scripts/dev/raftdev-risingwave-bootstrap.ts \
    packages/server/scripts/bootstrap-risingwave-local.ts packages/server/scripts/risingwave-bootstrap-barrier.ts \
    packages/server/drizzle/meta/_journal.json selfhost/risingwave.toml
} | sha256sum | cut -c1-16)

rw_check() {
  compose up -d --wait risingwave >/dev/null 2>&1 || return 1
  compose run --rm --no-deps -T -v "$SELF/scripts:/selfhost:ro" -v "$SRC/scripts/dev:/app/scripts/dev:ro" server \
    node --import @oxc-node/core/register /selfhost/rw-check.mjs
}

rw_rebuild() {
  log "rebuilding RisingWave (inputs $RW_HASH)"
  compose rm -s -f risingwave
  docker volume rm -f raft_rwdata >/dev/null
  compose up -d --wait risingwave
  local envfile
  envfile=$(mktemp)
  chmod 600 "$envfile"
  cat > "$envfile" <<EOF
DATABASE_URL=postgresql://postgres:${POSTGRES_PASSWORD}@127.0.0.1:${PG_HOST_PORT:-25432}/slock
RISINGWAVE_DATABASE_URL=postgresql://root@127.0.0.1:${RW_HOST_PORT:-24566}/dev
RISINGWAVE_CDC_HOST=slock-dev-selfhost-pg
RISINGWAVE_CDC_PORT=5432
RISINGWAVE_CDC_USERNAME=postgres
RISINGWAVE_CDC_PASSWORD=${POSTGRES_PASSWORD}
RAFTDEV_RISINGWAVE_BOOTSTRAP=1
EOF
  # Upstream's bootstrap insists on loopback URLs, so it runs on the host network.
  docker run --rm --network host --env-file "$envfile" \
    -v "$SRC/scripts/dev:/app/scripts/dev:ro" -v "$SRC/infra:/app/infra:ro" \
    -w /app/packages/server "raft-selfhost/server:$RAFT_IMAGE_TAG" \
    node --import @oxc-node/core/register scripts/bootstrap-risingwave-local.ts \
    || { rm -f "$envfile"; return 1; }
  rm -f "$envfile"
  echo "$RW_HASH" > "$STATE/rw_hash"
}

status risingwave "checking RisingWave"
if [ "${RW_REBUILD:-0}" = 1 ] || [ "$(cat "$STATE/rw_hash" 2>/dev/null)" != "$RW_HASH" ]; then
  rw_rebuild
elif ! rw_check; then
  log "RisingWave is missing relations or unreachable"
  rw_rebuild
fi

# ---- 4. switch ----------------------------------------------------------------------------
status switching "starting new containers"
SWITCHED=1
compose up -d --wait --wait-timeout 300 server web
compose up -d traefik

HTTPS_PORT=${RAFT_HTTPS_PORT:-443}
via_traefik() { curl --resolve "$RAFT_HOST:$HTTPS_PORT:127.0.0.1" "$@"; }
ok=0
for _ in $(seq 1 36); do
  if [ "$(via_traefik -sk -o /dev/null -w '%{http_code}' "https://$RAFT_HOST:$HTTPS_PORT/livez")" = 200 ] \
     && [ "$(via_traefik -sk -o /dev/null -w '%{http_code}' "https://$RAFT_HOST:$HTTPS_PORT/")" = 200 ]; then
    ok=1; break
  fi
  sleep 5
done
[ "$ok" = 1 ] || { log "health check through Traefik failed"; false; }

if ! via_traefik -s -o /dev/null --max-time 10 "https://$RAFT_HOST:$HTTPS_PORT/livez"; then
  log "warning: TLS certificate is not trusted yet (Let's Encrypt issuance may still be running)"
fi

# ---- 5. done ------------------------------------------------------------------------------
echo "$SHA" > "$STATE/deployed_sha"
echo "$RAFT_IMAGE_TAG" > "$STATE/deployed_tag"
rm -f "$STATE/failed_sha"
for f in autodeploy.sh backup.sh; do
  install -m 755 "$SELF/bin/$f" "$RAFT_HOME/bin/$f.new" && mv -f "$RAFT_HOME/bin/$f.new" "$RAFT_HOME/bin/$f"
done
# Keep the three newest builds of each image.
for repo in raft-selfhost/server raft-selfhost/web; do
  docker image ls "$repo" --format '{{.CreatedAt}}\t{{.Repository}}:{{.Tag}}' | sort -r | tail -n +4 | cut -f2 \
    | xargs -r docker image rm >/dev/null 2>&1 || true
done
status success "deployed"
log "deployed ${SHA}"
