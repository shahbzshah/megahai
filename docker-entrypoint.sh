#!/bin/sh
set -e

# PaaS runtimes (Railway, Render, ...) bind-mount the persistent volume at
# /app/server/data with root ownership, while the image runs as USER node.
# Chown the data dir before starting so better-sqlite3 can create the DB
# there, then drop back to the unprivileged user. Started as node (--user
# node), it skips the repair and runs the command directly.

# Best effort by design: chown fails legitimately under --cap-drop=CHOWN and on
# CIFS/NFS mounts that pin ownership. Startup must not abort over it — the app
# may still be able to write, and if it cannot it says so itself.
ensure_owned() {
  dir="$1"
  [ -n "$dir" ] || return 0

  if ! mkdir -p "$dir" 2>/dev/null; then
    echo "docker-entrypoint: could not create $dir; continuing" >&2
  fi
  [ -d "$dir" ] || return 0

  # Skip the recursive walk when the tree is already node-owned: on a large
  # data dir that is the whole boot cost of this entrypoint.
  if [ "$(stat -c %u "$dir" 2>/dev/null)" = "$NODE_UID" ]; then
    return 0
  fi

  if ! chown -R "$NODE_UID:$NODE_GID" "$dir" 2>/dev/null; then
    echo "docker-entrypoint: could not chown $dir; continuing" >&2
  fi
}

if [ "$(id -u)" = "0" ]; then
  NODE_UID="$(id -u node)"
  NODE_GID="$(id -g node)"

  ensure_owned /app/server/data
  # docker/README.md tells single-mount PaaS operators to point these at their
  # one persistent directory, which may sit outside /app/server/data.
  if [ -n "$FREEAPI_DB_PATH" ]; then
    ensure_owned "$(dirname "$FREEAPI_DB_PATH")"
  fi
  if [ -n "$FREEAPI_DB_BACKUP_PATH" ]; then
    ensure_owned "$(dirname "$FREEAPI_DB_BACKUP_PATH")"
  fi

  # Litestream: when a replica is configured (LITESTREAM_REPLICA_URL set)
  # and the command is the server itself, restore the DB from the replica
  # if this container has no copy, start the server, then start
  # `litestream replicate` once the server answers /api/ping (see below
  # for why replication waits). Skipped for any other command (e.g. the
  # build-time `id -u` checks) and when unconfigured.
  if [ -n "$LITESTREAM_REPLICA_URL" ] && [ "$1" = "node" ]; then
    if [ -z "$LITESTREAM_REPLICA_ENDPOINT" ] || [ -z "$LITESTREAM_ACCESS_KEY_ID" ] || [ -z "$LITESTREAM_SECRET_ACCESS_KEY" ]; then
      echo "docker-entrypoint: LITESTREAM_REPLICA_URL set but endpoint/keys missing; starting without replication" >&2
    else
      DB_PATH="${FREEAPI_DB_PATH:-/app/server/data/freeapi.db}"
      mkdir -p "$(dirname "$DB_PATH")"
      cat > /etc/litestream.yml <<EOF
dbs:
  - path: $DB_PATH
    replicas:
      - type: s3
        url: $LITESTREAM_REPLICA_URL
        endpoint: $LITESTREAM_REPLICA_ENDPOINT
        region: ${LITESTREAM_REPLICA_REGION:-auto}
        access-key-id: $LITESTREAM_ACCESS_KEY_ID
        secret-access-key: $LITESTREAM_SECRET_ACCESS_KEY
EOF
      chmod 600 /etc/litestream.yml
      # Litestream runs as the node user (via setpriv below), so the
      # root-written config must be node-owned or replicate dies with
      # "open /etc/litestream.yml: permission denied".
      chown "$NODE_UID:$NODE_GID" /etc/litestream.yml
      if [ ! -f "$DB_PATH" ]; then
        echo "docker-entrypoint: no local database, restoring from Litestream replica"
        if ! litestream restore -if-replica-exists -config /etc/litestream.yml "$DB_PATH" 2>/dev/null; then
          echo "docker-entrypoint: restore found no replica or failed; starting with a fresh database" >&2
        fi
        chown -R "$NODE_UID:$NODE_GID" "$(dirname "$DB_PATH")" 2>/dev/null || true
      fi
      # Start the server FIRST and bring Litestream up only once the
      # server answers /api/ping. Litestream's first sync holds a read
      # lock on the DB while it ships the startup burst, and the server's
      # own boot writes (migrations + declarative config) land in the
      # same window — on Render 2026-12-09 that collision killed the
      # deploy with "database is locked" one second after seeding.
      # Starting replication after the server is listening removes the
      # race; later writes contend only briefly, inside busy_timeout.
      echo "docker-entrypoint: starting server; Litestream replication follows once it answers /api/ping"
      setpriv --reuid=node --regid=node --init-groups -- "$@" &
      SERVER_PID=$!
      # Forward shutdown to both children from the moment the server
      # exists; LITESTREAM_PID is empty until replication starts.
      trap 'kill -TERM "$SERVER_PID" ${LITESTREAM_PID:-} 2>/dev/null' TERM INT
      PORT_TO_CHECK="${PORT:-3001}"
      i=0
      # Bounded attempts: a raw TCP connect with a 2s timeout, not an
      # HTTP fetch — a fetch can hang behind a proxy or a half-open
      # socket and stall this loop forever, and a listening port already
      # means boot finished (listen happens after migrations). Wall-clock
      # capped too, so even a pathological per-attempt cost cannot stall
      # replication past ~90s.
      WAIT_START=$(date +%s)
      while [ "$i" -lt 120 ]; do
        kill -0 "$SERVER_PID" 2>/dev/null || break
        if node -e "var s=require('net').connect({host:'127.0.0.1',port:$PORT_TO_CHECK});s.on('connect',function(){process.exit(0)});s.on('error',function(){process.exit(1)});s.setTimeout(2000,function(){s.destroy();process.exit(1)})" 2>/dev/null; then
          break
        fi
        sleep 0.5
        i=$((i+1))
        if [ $(( $(date +%s) - WAIT_START )) -ge 90 ]; then break; fi
      done
      if [ "$i" -ge 120 ]; then
        echo "docker-entrypoint: server did not answer on port $PORT_TO_CHECK within 60s; starting Litestream replication anyway" >&2
      fi
      if kill -0 "$SERVER_PID" 2>/dev/null; then
        echo "docker-entrypoint: server is up, starting Litestream replication"
        setpriv --reuid=node --regid=node --init-groups -- litestream replicate -config /etc/litestream.yml &
        LITESTREAM_PID=$!
        SERVER_STATUS=0
        wait "$SERVER_PID" || SERVER_STATUS=$?
        kill -TERM "$LITESTREAM_PID" 2>/dev/null || true
        wait "$LITESTREAM_PID" 2>/dev/null || true
        exit "$SERVER_STATUS"
      fi
      wait "$SERVER_PID" || exit $?
    fi
  fi

  # setpriv is installed in the runtime image; exec keeps node as PID 1 so
  # signals reach the server.
  exec setpriv --reuid=node --regid=node --init-groups -- "$@"
fi

exec "$@"
