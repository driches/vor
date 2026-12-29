#!/usr/bin/env bash
set -euo pipefail

# Expose only the scanners to the Action. Keep their dependencies out of
# the reviewed project and off the PATH used by its other linters.
tools="$(mktemp -d "$RUNNER_TEMP/vor-review.XXXXXXXX")"
mkdir "$tools/bin"
cp package.json package-lock.json "$tools/"
npm ci --ignore-scripts --prefix "$tools"
ln -s "$tools/node_modules/.bin/knip" "$tools/bin/knip"

python -m venv "$tools/bootstrap"
"$tools/bootstrap/bin/python" -m pip install --disable-pip-version-check \
  --only-binary=:all: --require-hashes -r uv.txt
uv="$tools/bootstrap/bin/uv"
"$uv" venv --python "$(command -v python)" "$tools/scan"
# Semgrep's Python metadata still selects affected mcp and wcmatch
# versions. The overrides apply only to this scan environment.
"$uv" pip install --python "$tools/scan/bin/python" --only-binary :all: \
  --require-hashes --overrides overrides.txt -r requirements.txt
ln -s "$tools/scan/bin/semgrep" "$tools/bin/semgrep"
echo "$tools/bin" >> "$GITHUB_PATH"
