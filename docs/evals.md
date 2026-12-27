# Evaluation Suite

Vor's evaluation harness measures precision, recall, F1, false-positive rate, architecture enforcement, reference-doc adherence, prompt-cache efficiency, and cost across every deterministic scanner and semantic review capability.

## Three-tier evaluation model

1. **Offline deterministic accuracy suite (`npm run eval:deterministic`)**
   - Zero LLM calls and zero live external HTTP calls (OSV queries use deterministic fixtures in [scripts/eval/osv-stub.ts](../scripts/eval/osv-stub.ts)).
   - Exercises every deterministic PR scanner (`secrets`, `debris`, `migration-safety`, `dependency-hygiene`, `dependency-cve`, `architecture`) plus negative controls and whole-repository architecture graph checks (`cycles`, `barrel_depth`, `max_fan_out`, `strict_layers`, ignore/baseline suppressions).
   - Also enforced in `npm test` via [scripts/eval/accuracy-suite.test.ts](../scripts/eval/accuracy-suite.test.ts) (requires 100% recall and 0 false positives across every deterministic capability domain and negative control).

2. **Live LLM capability-matrix runner (`npm run eval:live`)**
   - Runs synthetic cases (default: all 40 cases under `tests/fixtures/golden-repo/cases/`, planted into a temp workspace) or a private golden dataset (`--golden-repo <path>`) against real Anthropic, OpenAI, or Ollama (local or cloud) models.
   - Emits per-domain and per-case JSON + Markdown scorecards under gitignored `eval-reports/` (or `--output-dir <path>`).

3. **Hugging Face real-world benchmarks (`npm run eval:hf`)**
   - Downloads and caches `Qodo/PR-Review-Bench` (real multi-language PRs + repo rules across 8 repositories) and `CIRCL/vulnerability-cwe-patch` (real CVE/CWE unified diffs inverted into vulnerable PRs plus paired forward-fix negative controls) under gitignored `eval-datasets/`.
   - Evaluates location overlap plus `claude-haiku-4-5` semantic matching and emits `.json` / `.md` reports under gitignored `eval-reports/`.

See [docs/eval-findings.md](eval-findings.md) for recorded multi-tier benchmark scores and prioritized improvement areas.

## Capability domains

Every benchmark case in [scripts/eval/suite-manifest.ts](../scripts/eval/suite-manifest.ts) and whole-repo scenario in [scripts/eval/repo-arch-suite.ts](../scripts/eval/repo-arch-suite.ts) belongs to a canonical domain:

| Domain | Mode | What is evaluated |
| --- | --- | --- |
| `secrets` | Deterministic | AWS keys, GitHub PATs, PEM keys, Anthropic, OpenAI, Stripe, Slack, GitLab, SendGrid |
| `debris` | Deterministic | Merge-conflict markers, focused tests (`.only`/`fit`), `debugger`, `breakpoint()` |
| `migration-safety` | Deterministic | `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `NOT NULL` without default |
| `dependency-hygiene` | Deterministic | `lockfile-drift`, `non-registry-source`, `unpinned-range`, synced workspace controls |
| `dependency-cve` | Deterministic | OSV advisories across npm, PyPI (`requirements.txt` & `poetry.lock`), Go (`go.sum`), Cargo (`Cargo.lock`) |
| `conventions` | Deterministic | Opt-in regex, forbidden/required path, and line-length convention rules |
| `sast` | Deterministic | Real subprocess runs for `eslint`, `tsc`, `ruff`, `dart analyze`, `actionlint`, and offline `semgrep` |
| `image-ocr` | Deterministic | Local OCR extraction and redaction of secrets inside image diffs |
| `coverage-delta` | Deterministic | Istanbul/Vitest uncovered added-line attribution |
| `architecture-static` | Deterministic / Hybrid | Layer boundaries, forbidden packages, `allow_type_imports`, ignore/baseline suppressions, multi-language monorepo imports |
| `architecture-repo-graph` | Deterministic | Whole-repo context/layer cycles, barrel re-export laundering, coupling `max_fan_out`, `strict_layers` |
| `architecture-semantic` | Semantic | Semantic architectural violations (I/O or business logic leaks) |
| `references` | Semantic | Inline vs `on_demand` reference routing, `applies_to` scoping, ADR citation accuracy, tool read P/R |
| `security-semantic` | Semantic | SQL injection, path traversal, `eval()`, IDOR auth bypass, TOCTOU races, swallowed webhook errors |
| `correctness` | Semantic | Null checks, off-by-one loops, cross-file breaking API contracts via blast radius, diff-invisible multi-file invariant chains |
| `performance` | Semantic | N+1 queries, sequential `await` in async loops |
| `mixed` | Deterministic / Hybrid | Multi-domain overlap cases (`demo`, `mixed-bag`, `mixed-vulns`) |
| `negative-control` | Negative control | Clean multi-file PRs, adversarial near-miss lookalikes (allowlisted dynamic SQL, `realpath` containment, atomic `UPDATE`, non-swallowed `401` catch), untouched pre-existing credentials, compliant `DEFAULT` DDL, type-only imports |

## Common commands

```sh
# Offline deterministic benchmark & regression gate (prints scorecard, writes eval-reports/)
npm run eval:deterministic

# Offline scorecard check in CI without writing files
npm run eval:deterministic -- --no-write

# Filter deterministic run by domain
npm run eval:deterministic -- --domain secrets,architecture-static

# Run live LLM capability matrix on semantic + reference domains (requires API key)
npm run eval:live -- --mode semantic --model claude-sonnet-4-6

# Run a single live domain or case
npm run eval:live -- --domain security-semantic --model claude-haiku-4-5
npm run eval:live -- --case semantic-blast-radius-contract

# Score a private golden dataset outside the public repo
GOLDEN_REPO_PATH=../vor-golden npm run eval:live -- --golden-repo ../vor-golden --output-dir ../vor-golden/reports

# Run Hugging Face real-world Qodo PR-Review-Bench + CIRCL CWE patch benchmarks
npm run eval:hf -- --dataset all --limit 8 --circl-negatives 4 --model claude-sonnet-4-6

# Run against Ollama Cloud or a local Ollama daemon
npm run eval:hf -- --dataset qodo --limit 8 --qodo-checkout --model kimi-k3.1-pro --provider ollama --max-turns 18
npm run eval:live -- --case multi-file-invariant-chain,adversarial-near-miss-negative-control --model qwen3.8:27b-mlx --provider ollama --ollama-host http://localhost:11434
```

## Adding a new capability benchmark

1. Add or reuse a plant template under `scripts/plant/` and register it in `scripts/plant/registry.ts` (update `scripts/plant/registry.test.ts`).
2. Create `tests/fixtures/golden-repo/cases/<case-id>/` with `before/` and `plants.yml` (quote anchor strings containing `: ` in YAML).
3. Register `<case-id>` in `PUBLIC_SUITE_MANIFEST` inside [scripts/eval/suite-manifest.ts](../scripts/eval/suite-manifest.ts) and bump the case floor in [scripts/eval/all-cases-smoke.test.ts](../scripts/eval/all-cases-smoke.test.ts).
4. Verify with `npm test` and `npm run eval:deterministic -- --no-write`.
