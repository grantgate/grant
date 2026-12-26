#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Starts an image of Grant on an empty /data, with a read-only root file system, and fails with what is wrong.
# It removes the container and the volume it makes. Usage: deploy/docker/test-image.sh IMAGE
set -euo pipefail

image=${1:?usage: test-image.sh IMAGE}
name="grant-test-$$-$RANDOM"
# Not the default port, so that the health check is seen to follow GRANT_PORT.
port=9090

cleanup() {
    docker rm -f "$name" >/dev/null 2>&1 || true
    docker volume rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
fail() {
    echo "test-image: $1" >&2
    docker logs "$name" >&2 || true
    exit 1
}

key=$(openssl rand -base64 32)
docker run -d --name "$name" --read-only -p "127.0.0.1::$port" -v "$name:/data" --health-interval 1s \
    -e GRANT_PORT="$port" -e GRANT_BASE_URL="http://localhost:$port" \
    -e GRANT_MASTER_KEY="$key" \
    "$image" >/dev/null
address=$(docker port "$name" "$port") || fail 'it stopped before it listened'
curl --fail --silent --show-error --retry 30 --retry-delay 1 --retry-all-errors \
    "http://$address/healthz" >/dev/null || fail 'GET /healthz did not answer'

health=starting
for _ in $(seq 30); do
    health=$(docker inspect --format '{{.State.Health.Status}}' "$name")
    [[ $health == healthy ]] && break
    sleep 1
done
[[ $health == healthy ]] || fail "the health check of the image says $health"

# The server itself is not root, and it made its database on the volume.
uid=$(docker exec "$name" stat -c %u /proc/1)
[[ $uid =~ ^[1-9][0-9]*$ ]] || fail "the server runs as uid $uid, not as a user other than root"
docker exec "$name" test -s /data/grant.db || fail 'there is no database in /data'
docker exec "$name" sh -c '! command -v npm && ! test -e /app/server/src' >/dev/null ||
    fail 'the image holds a package manager or the sources of the server'

# A sort too large for memory goes to a temporary file, which a read-only root file system must not stop.
docker exec -i --workdir /app/server "$name" node - <<'JS' || fail 'SQLite cannot sort a large table'
const { createRequire } = require('node:module')
const { realpathSync } = require('node:fs')
const load = createRequire(`${realpathSync('node_modules/@grantgate/db')}/package.json`)
const db = new (load('better-sqlite3'))('/data/sort.db')
db.pragma('cache_size = 1')
db.exec('CREATE TABLE t (a BLOB)')
const insert = db.prepare('INSERT INTO t VALUES (randomblob(1024))')
db.transaction(() => { for (let i = 0; i < 8000; i++) insert.run() })()
db.prepare('SELECT a FROM t ORDER BY a').all()
JS

# Told to stop, it ends by itself, and says that it ended well.
docker stop "$name" >/dev/null
code=$(docker inspect --format '{{.State.ExitCode}}' "$name")
[[ $code == 0 ]] || fail "docker stop ended it with exit code $code, not 0"
echo "test-image: $image started, answered, sorted on a read-only root file system and stopped"
