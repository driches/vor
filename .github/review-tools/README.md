# Review tools

The two manual review workflows share this Linux x64 installation. The CI smoke
test runs on changes to the installer, the workflow files or Vor's Semgrep
rules. It checks known findings with no model key or PR write permission.
Only the Knip and Semgrep executables are added to the job path.

## Updating the locks

Run these commands from this directory with Node 24, Python 3.12 and uv 0.13.6.
Check the new versions against OSV and review the lock diffs before merging.
Set `KNIP_VERSION` to an exact version. Its install uses npm's lock and disables scripts.

```sh
npm install --package-lock-only --ignore-scripts --save-exact knip@"$KNIP_VERSION"
npm ci --ignore-scripts
npm audit
uv pip compile --python-version 3.12 --python-platform x86_64-manylinux_2_36 \
  --only-binary :all: --generate-hashes --no-header --override overrides.txt \
  requirements.in -o requirements.txt
```

The uv bootstrap hash in `uv.txt` is for the Linux x86-64 wheel. Update it
from the matching PyPI release when changing uv.

## Temporary Semgrep overrides

Semgrep 1.190.0 declares `mcp==1.29.0` and `wcmatch~=8.3`. These constraints
select versions with published advisories. The isolated scanner environment
uses hashed overrides for MCP 1.30.0 and wcmatch 13.0.2. They deliberately
differ from upstream metadata, so `uv pip check` reports those two conflicts.
Use this environment only for `semgrep scan`. Vor's own MCP server is
TypeScript and has no dependency on either Python package.

On each Semgrep update, first try compiling without `--override`. Remove each
override as soon as upstream allows a patched version. Keep the installer and
lock generation commands in sync. The Linux smoke test must still find the
expected line with the bundled rules and report no scan errors.
