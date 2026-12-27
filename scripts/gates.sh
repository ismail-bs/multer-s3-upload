#!/usr/bin/env bash
# Every check before a release, in one script, the same locally and in CI.
# It never publishes. Stops at the first check that fails. Needs no S3 and no network
# beyond npm: the tests start a stand-in for S3 themselves.
#
#   npm run gates              # all checks
#   npm run gates -- --quick   # without the installs in fresh projects
set -euo pipefail
cd "$(dirname "$0")/.."

gate() {
  echo
  echo "▶ $1"
  shift
  "$@"
}

gate "format" npx prettier --check .
gate "lint" npx eslint .
gate "types" npm run -s test:types
gate "tests on Express 4 and 5, comparison with multer-s3, coverage" npm run -s test:coverage
gate "publint + arethetypeswrong" npm run -s lint:package
gate "files and size of the tarball" node scripts/check-pack.mjs

if [[ "${1:-}" != "--quick" ]]; then
  gate "packed tarball in fresh projects" node scripts/runtimes.mjs --only node,node-require,tsx,bun,esbuild,nest12
fi

echo
echo "✔ all gates passed"
