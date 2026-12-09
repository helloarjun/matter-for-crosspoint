#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> Pairing tests"
node --test tests/pairing.test.cjs

echo "==> Go vet, race tests, and gofmt"
go vet ./...
go test -race ./...
if [ -n "$(gofmt -l *.go)" ]; then
  echo "Unformatted Go files:"
  gofmt -l *.go
  exit 1
fi

echo "==> Worker build, Worker tests, and Python setup tests"
(
  cd worker
  npm run build
  npm test
  python3 -B -m unittest test_setup
)

echo "All checks passed."
