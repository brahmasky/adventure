#!/bin/bash
# Wrapper launchd execs to run the omp auth-gateway (profile houge-gateway, 127.0.0.1:18766).
# The gateway talks to the vault (auth-broker, 127.0.0.1:18765) with a bearer token. That token is
# read from its 0600 file HERE, at start, so no plist, argv or log ever holds it.
# $OMP (omp's absolute path) comes from the plist's EnvironmentVariables; unset fails loud (set -u).
set -euo pipefail

OMP_AUTH_BROKER_TOKEN="$(cat "$HOME/.omp/profiles/houge-vault/auth-broker.token")"
export OMP_AUTH_BROKER_TOKEN
export OMP_AUTH_BROKER_URL=http://127.0.0.1:18765

exec "$OMP" --profile houge-gateway auth-gateway serve --bind=127.0.0.1:18766 --clients="$HOME/.omp/profiles/houge-gateway/clients.json"
