# Security & quality scanning

Deterministic scanners run in parallel with the AI review across local CLI, dashboard, MCP, and GitHub Action runs. Their findings share the same severity pipeline and are tagged with provenance so you can tell at a glance which tool surfaced each finding.

## Default scanners

When `security.enabled` is true (the default), six deterministic scanners run automatically:

### Dependency CVEs

Parses changed lockfiles and queries [OSV.dev](https://osv.dev) for known vulnerabilities. Supported ecosystems:

- **npm**: `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`
- **PyPI**: `requirements.txt` (`==`-pinned lines only) and `poetry.lock` (packages resolved from PyPI; git/path/custom-index deps are skipped)
- **Go**: `go.sum` — module code lines only (`/go.mod`-only entries are pruned indirect deps whose code never ships, so they're skipped)
- **crates.io**: `Cargo.lock` — packages resolved from crates.io (local path/workspace members and git deps are skipped)

Uses the OSV.dev `/v1/querybatch` and `/v1/vulns/{id}` endpoints. No auth, no account, no per-call cost. Findings appear inline on the lockfile line with the version pin, tagged `_via OSV · GHSA-…_`.

For self-hosted or air-gapped setups, point `security.scanners.dependency_cve.osv_endpoint` at a local mirror.

### Secrets

Scans **added lines** in the diff for high-confidence credential patterns. Pre-existing secrets in untouched code are out of scope for the current change. Matches are masked before posting.

Detected patterns:
- AWS access keys (`AKIA…`)
- AWS secret keys (entropy-gated)
- GitHub classic PATs (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`)
- GitHub fine-grained PATs (`github_pat_`)
- Slack tokens (`xox[baprs]-`)
- Stripe live/restricted keys (`sk_live_`, `rk_live_`)
- Google API keys (`AIza…`)
- npm tokens (`npm_…`)
- Anthropic API keys (`sk-ant-…`)
- OpenAI API keys (`sk-…T3BlbkFJ…` — covers legacy, project, service-account, and admin formats)
- GitLab PATs (`glpat-…`)
- Hugging Face tokens (`hf_…`)
- SendGrid API keys (`SG.….…`)
- DigitalOcean tokens (`dop_v1_…`, `doo_v1_…`, `dor_v1_…`)
- PEM private key headers
- JSON Web Tokens (`eyJ…`-prefixed 3-segment shape)

To cast a wider net at the cost of false positives, enable `security.scanners.secrets.include_generic_entropy: true`.

Full list of pattern IDs in [`src/scanners/secrets-patterns.ts`](src/scanners/secrets-patterns.ts).

### SAST

Runs the repo's own linters against changed files at zero token cost. Each linter activates only when its binary is available in the checkout — silent on stacks it doesn't apply to.

| Linter | Stack |
|---|---|
| ESLint | JavaScript / TypeScript |
| `tsc` | TypeScript |
| knip | TypeScript (unused exports) |
| Ruff | Python |
| `dart analyze` | Dart |
| golangci-lint | Go |
| actionlint | GitHub Actions workflows |
| Semgrep | All — `--config=auto` plus any custom rules under `.vor/semgrep-rules/` |

For strictly offline Semgrep runs with zero network calls, set `security.scanners.sast.semgrep.auto_config: false` so Semgrep runs only your local `.vor/semgrep-rules/` with `--metrics=off`.

Disable all SAST with `security.scanners.sast.enabled: false`.

### Debris

Inspects added lines for leftover development artifacts: merge-conflict markers, debugger statements, focused tests (`.only`), and stray debug logging. Zero external dependencies and zero network calls.

### Migration safety

Flags risky DDL in database migration files, including destructive statements (`DROP TABLE`, `DROP COLUMN`) and adding `NOT NULL` columns without default values.

### Dependency hygiene

Inspects npm-style `package.json` manifests for lockfile drift, newly added wildcard or open-ended ranges (`*`, `latest`, `>=…`), and git, URL, or file dependency sources.

## Opt-in and reserved scanners

### Conventions (opt-in)

Enable `security.scanners.conventions.enabled: true` to enforce lightweight repository rules at zero LLM cost: `max_line_length` (with glob and URL exemptions), added/renamed path regex rules (`forbid_path_regex`, `require_path_regex`), and added-line regex rules (`added_line_regex`, `unless_regex`).

### Coverage delta (opt-in)

Enable `security.scanners.coverage_delta.enabled: true` to run a detected Vitest, Jest, or pytest-cov workflow and flag uncovered added lines. Off by default because full test coverage runs can be slow and require project test dependencies.

### Image OCR (opt-in)

Off by default. When enabled (`security.scanners.image_ocr.enabled: true`), OCRs PNG/JPG/GIF/WEBP/BMP files added by the change and runs the same credential patterns over the extracted text. Useful for catching keys visible inside screenshots of a terminal, `.env` file, or cloud console.

Because GitHub can't anchor inline comments on binary files, image-OCR findings appear in a dedicated "Security findings in binary files" section of the review summary.

### Container CVEs

Stub in v1 — not yet active. The `.vor.yml` slot is reserved so v2 can plug in without breaking your config.

## Scanner coverage

If a scanner fails, times out, or hits an upstream error (such as an OSV outage), or if a linter binary isn't installed in the workspace, Vor reports it in a `Scanner coverage` section of the review summary instead of silently looking like a clean scan.

## Suppressing findings — `.vor/security-ignore.yml`

Commit this file to your repo to suppress specific findings. All entry types support a required `reason` and an optional `expires` (`YYYY-MM-DD` or full RFC3339 timestamp). Expired entries still suppress the finding but emit a notice in the run log so you don't forget to revisit them.

```yaml
entries:
  # Suppress a specific GHSA across any package
  - ghsa_id: GHSA-xxxx-xxxx-xxxx
    reason: "Internal-only service, no external input"
    expires: 2026-12-31

  # Suppress a specific CVE
  - cve_id: CVE-2025-12345
    reason: "Patch shipped in v2.1.0"

  # Suppress by package + semver range
  - package:
      name: lodash
      ecosystem: npm           # npm | PyPI | Go | crates.io
      version: ">=4.17.20 <4.18.0"
    reason: "Vendor pin until next major"

  # Suppress secrets in a specific file (e.g. test fixtures)
  - file: src/__fixtures__/aws-test-key.txt
    rule: "secret:aws-access-key-id"
    reason: "Synthetic test fixture, never deployed"
```

Supported `rule` values for `file` entries are `secret:<pattern-id>` for any pattern id in [`src/scanners/secrets-patterns.ts`](src/scanners/secrets-patterns.ts):
- `secret:aws-access-key-id`, `secret:aws-secret-access-key`
- `secret:github-pat-classic`, `secret:github-pat-oauth`, `secret:github-pat-user-server`, `secret:github-pat-server-server`, `secret:github-pat-refresh`, `secret:github-pat-fine-grained`
- `secret:slack-token`, `secret:stripe-live-key`, `secret:stripe-restricted-key`, `secret:google-api-key`, `secret:npm-access-token`
- `secret:anthropic-api-key`, `secret:openai-api-key`, `secret:gitlab-pat`, `secret:huggingface-token`, `secret:sendgrid-api-key`, `secret:digitalocean-token`
- `secret:private-key-pem`, `secret:jwt`, `secret:generic-high-entropy`

And for dependency CVEs: `osv:<id>` (e.g. `osv:GHSA-jf85-cpcp-j695`)

If the ignore file is missing, malformed, or fails schema validation, Vor degrades to "no suppressions" and logs a warning — a typo in the ignore file will never block your code review.
