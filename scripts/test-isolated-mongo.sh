#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
docker_bin="$(printenv DOCKER_BIN || printf docker)"
export PET_TEST_MONGO_PASSWORD="$(openssl rand -hex 16)"
cid=$("$docker_bin" run -d --rm -p 127.0.0.1::27017 -e MONGO_INITDB_ROOT_USERNAME=fixtureAdmin -e "MONGO_INITDB_ROOT_PASSWORD=$PET_TEST_MONGO_PASSWORD" mongo:6.0)
trap '"$docker_bin" rm -f "$cid" >/dev/null 2>&1 || true' EXIT
export PET_TEST_MONGO_PORT=$("$docker_bin" port "$cid" 27017/tcp | awk -F: '{print $NF}')
for _ in $(seq 1 40); do
  if "$docker_bin" exec "$cid" mongosh --quiet -u fixtureAdmin -p "$PET_TEST_MONGO_PASSWORD" --authenticationDatabase admin --eval 'quit(db.adminCommand({ping:1}).ok===1 ? 0 : 1)' >/dev/null 2>&1; then
    npm test
    exit
  fi
  sleep .5
done
echo "Temporary MongoDB did not become ready" >&2
exit 1
