#!/usr/bin/env bash
set -euo pipefail

rules="$GITHUB_WORKSPACE/.vor/semgrep-rules"
cd "$(mktemp -d "$RUNNER_TEMP/vor-smoke.XXXXXXXX")"
echo '{"name":"fixture","main":"index.js"}' > package.json
echo 'export {used} from "./lib.js";' > index.js
echo 'export const used = 1; export const unused = 2;' > lib.js
# Knip reports findings with exit code 1. Reject a clean result or a crash.
status=0
knip --reporter json > knip-result.json || status=$?
test "$status" = 1
cat > example.ts <<'SOURCE'
import fs from 'node:fs';
export async function example(file: string) {
  return fs.readFileSync(file, 'utf8');
}
SOURCE
semgrep scan --json --quiet --config "$rules" --no-rewrite-rule-ids \
  --disable-version-check --metrics=off -- example.ts > semgrep.json
node <<'NODE'
const assert = require('node:assert/strict');
const knip = require('./knip-result.json');
const semgrep = require('./semgrep.json');
assert(knip.issues.some(file => file.file === 'lib.js' &&
  file.exports.some(entry => entry.name === 'unused' && entry.line === 1)));
assert.deepEqual(semgrep.errors, []);
assert(semgrep.results.some(finding =>
  finding.check_id === 'vor.sync-in-async.readFileSync' && finding.start.line === 3));
NODE
