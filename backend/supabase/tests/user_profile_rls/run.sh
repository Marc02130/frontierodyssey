#!/usr/bin/env bash
# Runs the user_profile authorization tests against the migrations in this repo.
# The suite is expected to fail until row level security is enabled on
# public.user_profile.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
MIGRATIONS_DIR="${MIGRATIONS_DIR:-$ROOT/backend/supabase/migrations}"
PG_BIN="/usr/lib/postgresql/16/bin"
PG_PORT="${PG_PORT:-54329}"
API_PORT="${API_PORT:-3001}"
DATA_DIR="${DATA_DIR:-/tmp/user-profile-rls-pg}"
POSTGREST_BIN="${POSTGREST_BIN:-/tmp/postgrest-v12.2.11/postgrest}"
DB_NAME="frontier_test"

if [[ ! -x "$POSTGREST_BIN" ]]; then
  echo "PostgREST 12.2.11 is required at $POSTGREST_BIN" >&2
  exit 1
fi

if sudo -u postgres "$PG_BIN/pg_ctl" -D "$DATA_DIR" status >/dev/null 2>&1; then
  sudo -u postgres "$PG_BIN/pg_ctl" -D "$DATA_DIR" stop -m fast >/dev/null 2>&1 || true
fi
sudo rm -rf "$DATA_DIR"
sudo mkdir -p "$DATA_DIR"
sudo chown postgres:postgres "$DATA_DIR"
sudo -u postgres "$PG_BIN/initdb" -D "$DATA_DIR" --auth-local=trust --auth-host=trust --username=postgres >/tmp/user-profile-rls-initdb.log

sudo -u postgres "$PG_BIN/pg_ctl" -D "$DATA_DIR" -l /tmp/user-profile-rls-pg.log -o "-p $PG_PORT -k $DATA_DIR -c listen_addresses=127.0.0.1" start

cleanup() {
  if [[ -n "${PROXY_PID:-}" ]]; then
    kill "$PROXY_PID" >/dev/null 2>&1 || true
    wait "$PROXY_PID" 2>/dev/null || true
  fi
  if [[ -n "${POSTGREST_PID:-}" ]]; then
    kill "$POSTGREST_PID" >/dev/null 2>&1 || true
    wait "$POSTGREST_PID" 2>/dev/null || true
  fi
  sudo -u postgres "$PG_BIN/pg_ctl" -D "$DATA_DIR" stop -m fast >/dev/null 2>&1 || true
}
trap cleanup EXIT

export PGHOST=127.0.0.1
export PGPORT="$PG_PORT"
export PGUSER=postgres
export PGDATABASE="$DB_NAME"
export PGOPTIONS="-c search_path=public,extensions"

sudo -u postgres "$PG_BIN/createdb" -h 127.0.0.1 -p "$PG_PORT" "$DB_NAME"
psql -v ON_ERROR_STOP=1 -f "$HERE/platform_bootstrap.sql" >/tmp/user-profile-rls-bootstrap.log

# Each migration file is applied on its own, as the README runs the schema and
# profile files as separate pushes. A later file still applies when an earlier
# file stops. 000002 must apply; that is the table under test.
for migration in "$MIGRATIONS_DIR"/*.sql; do
  name="$(basename "$migration")"
  echo "Applying $name"
  if ! psql -v ON_ERROR_STOP=1 -f "$migration" >"/tmp/user-profile-rls-$name.log" 2>&1; then
    echo "Migration $name failed:" >&2
    cat "/tmp/user-profile-rls-$name.log" >&2
    if [[ "$name" == "000002_user_profile.sql" ]]; then
      exit 1
    fi
  fi
done
psql -v ON_ERROR_STOP=1 -c "SELECT to_regclass('public.user_profile') IS NOT NULL;" | grep -q t

if [[ ! -d "$HERE/node_modules/@supabase/supabase-js" ]]; then
  npm install --prefix "$HERE" --silent
fi

JWT_SECRET="$(openssl rand -hex 32)"
NOW="$(date +%s)"
ANON_KEY="$(
  JWT_SECRET="$JWT_SECRET" NOW="$NOW" node --input-type=module -e '
    import crypto from "node:crypto";
    const secret = process.env.JWT_SECRET;
    const now = Number(process.env.NOW);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ role: "anon", iat: now, exp: now + 3600 })).toString("base64url");
    const signature = crypto.createHmac("sha256", secret).update(header + "." + body).digest("base64url");
    process.stdout.write(header + "." + body + "." + signature);
  '
)"

CONFIG="$(mktemp)"
cat >"$CONFIG" <<EOF
db-uri = "postgres://authenticator@127.0.0.1:${PG_PORT}/${DB_NAME}"
db-schemas = "public"
db-anon-role = "anon"
jwt-secret = "${JWT_SECRET}"
server-host = "127.0.0.1"
server-port = ${API_PORT}
EOF

stdbuf -oL "$POSTGREST_BIN" "$CONFIG" >/tmp/user-profile-rls-postgrest.log 2>&1 &
POSTGREST_PID=$!

# supabase-js appends /rest/v1. Kong (docker/volumes/api/kong.yml, service rest-v1)
# strips that prefix and forwards to PostgREST. This proxy does only that strip.
export PROXY_PORT="${PROXY_PORT:-3002}"
export UPSTREAM="http://127.0.0.1:${API_PORT}"
node --input-type=module -e '
  import http from "node:http";
  const upstream = new URL(process.env.UPSTREAM);
  const server = http.createServer((req, res) => {
    const incoming = new URL(req.url, "http://127.0.0.1");
    let path = incoming.pathname;
    if (path === "/rest/v1" || path.startsWith("/rest/v1/")) path = path.slice("/rest/v1".length) || "/";
    const headers = { ...req.headers, host: upstream.host };
    const forwarded = http.request(
      { protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port, method: req.method, path: path + incoming.search, headers },
      (upstreamResponse) => {
        res.writeHead(upstreamResponse.statusCode, upstreamResponse.headers);
        upstreamResponse.pipe(res);
      },
    );
    forwarded.on("error", (error) => {
      res.writeHead(502);
      res.end(error.message);
    });
    req.pipe(forwarded);
  });
  server.listen(Number(process.env.PROXY_PORT), "127.0.0.1");
' >/tmp/user-profile-rls-proxy.log 2>&1 &
PROXY_PID=$!

for _ in $(seq 1 50); do
  if curl -sf "http://127.0.0.1:${API_PORT}/" >/dev/null; then
    break
  fi
  if ! kill -0 "$POSTGREST_PID" 2>/dev/null; then
    echo "PostgREST exited" >&2
    cat /tmp/user-profile-rls-postgrest.log >&2
    exit 1
  fi
  sleep 0.2
done

export API_URL="http://127.0.0.1:${PROXY_PORT}"
export JWT_SECRET
export ANON_KEY
cd "$HERE"
node --test --test-concurrency=1 user_profile_rls.test.mjs
