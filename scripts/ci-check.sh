#!/bin/sh
set -eu

# Overlap formatting with the read-only checks. Keep TypeScript and
# type-aware Oxlint separate so their memory peaks don't coincide.
prettier --check . &
format_pid=$!
trap 'kill "$format_pid" 2>/dev/null || true' EXIT

knip
node --test scripts/selfhost-deploy-preflight.test.mjs scripts/selfhost-binding-envelope.test.mjs scripts/selfhost-capture.test.mjs
pnpm db:check
tsc --noEmit -p tests/badseo/tsconfig.json
tsc --noEmit -p tsconfig.report-widgets.json
tsc --noEmit

wait "$format_pid"
trap - EXIT
pnpm lint

pnpm sync-plugin-skills
changes=$(git status --porcelain -- plugins/openseo/skills)
if [ -n "$changes" ]; then
  printf '%s\n' 'Commit the updated plugin skills.' "$changes" >&2
  exit 1
fi
