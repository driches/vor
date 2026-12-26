# Evaluation Findings & Improvement Backlog

Baseline accuracy measurements captured on `claude-sonnet-4-6` (and offline deterministic scanners) across all three evaluation tiers:

1. **Tier 1 — Offline deterministic suite (`npm run eval:deterministic`)**
2. **Tier 2 — Live synthetic suite (`npm run eval:live`)**
3. **Tier 3 — Live Hugging Face real-world PRs & CVEs (`npm run eval:hf`)**

> All numbers below were observed from runs saved in `eval-reports/` on 2026-12-08 (`deterministic-2026-12-08T21-27-52-081Z.json`, `live-2026-12-08T21-36-00-706Z.json`, re-check of fixed fixtures on 2026-12-08T21:53:58Z, and `hf-2026-12-08T21-52-43-445Z.json`).

---

## Executive Summary Across All Three Tiers

| Tier / Dataset | Cases | Truths | TP | FN | FP / Unlisted | Recall | Precision | Cost | Cache Hit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Tier 1: Offline Deterministic** (PR + Repo Graph) | 23 | 47 | 47 | 0 | 0 FP | **100%** | **100%** | $0.0000 | — |
| **Tier 2: Live Synthetic — Non-Reference** (`arch`, `security-semantic`, `correctness`, `performance`, `mixed`, `negative-control`) | 19 | 26 | 26 | 0 | 0 FP | **100%** | **100%** | $0.8650 | 81% |
| **Tier 2: Live Synthetic — `references`** (3 cases) | 3 | 6 | 3 | 3 | 4 FP | **50%** | **43%** | $0.1846 | ~81% |
| **Tier 3: Hugging Face `Qodo/PR-Review-Bench`** (8 repos/langs) | 8 | 52 | 18 | 34 | 1 FP / 1 unlisted | **35%** | **95% adj** | $2.3953 | **92%** |
| **Tier 3: Hugging Face `CIRCL/vulnerability-cwe-patch`** (8 CWEs) | 8 | 8 | 8 | 0 | 0 FP / 6 unlisted | **100%** | **100% adj** | $0.5852 | **92%** |
| **Tier 3: Hugging Face `CIRCL` Fix Negative Controls** (4 patches) | 4 | 0 | 0 | 0 | 1 FP / 3 unlisted | **100%** | 0% (1/4 noisy; see below) | $0.3676 | **94%** |

*(Notes: Adjusted precision excludes valid real unlisted findings verified by the semantic judge. On Tier 2, `refs-applies-to-scoping` and `semantic-blast-radius-contract` also caught and led to fixing two double-body anchor bugs in those two new fixtures, verified clean on a targeted re-run.)*

---

## Tier 1 & Tier 2 Breakdown

### What is working well

- **Deterministic scanners + whole-repo architecture graph (`100% Recall`, `100% Precision`, `0 FP`)**:
  - `secrets` (5 cases, 12 truths across AWS, GitHub PAT, PEM, Anthropic, OpenAI, Stripe, Slack, GitLab, SendGrid): `12/12`, `0 FP`.
  - `debris` (`merge-conflict`, `.only`, `debugger`, `breakpoint()`, clean `fit()` control): `4/4`, `0 FP`.
  - `migration-safety` (`DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `NOT NULL` without default, clean `DEFAULT` control): `4/4`, `0 FP`.
  - `dependency-hygiene` (`lockfile-drift`, `non-registry-source`, `unpinned-range`, synced workspace control): `3/3`, `0 FP`.
  - `dependency-cve` (stubbed OSV across npm, PyPI `requirements.txt` & `poetry.lock`, Go `go.sum`, Rust `Cargo.lock` + pruned/local controls): `9/9`, `0 FP`.
  - `architecture-static` (`hexagonal`, `allow_type_imports`, `.vor/security-ignore.yml`, `.vor/arch-baseline.json`, Python/Go/Rust/TS paths): `8/8`, `0 FP`.
  - `architecture-repo-graph` (context/layer cycles, barrel re-export laundering vs `public_api` facade control, `max_fan_out`, `strict_layers`): `5/5`, `0 FP`.
  - Negative controls (`secrets-negative-control`, `arch-refs-negative-control`, `clean-pr-negative-control`): `0 FP` across all 3 offline AND live with `claude-sonnet-4-6`.
- **Semantic Security, Architecture, Correctness, & Performance (`100% Recall`, `100% Precision`, `0 Scanner/AI Dups`)**:
  - Caught all planted SQL injection, path traversal, `eval()`, IDOR missing ownership checks, TOCTOU race condition, swallowed webhook errors, N+1 queries, async loop serialization, off-by-one loops, null dereferences, cross-file breaking return-type contracts, and semantic hexagonal violations without duplicating scanner findings.

---

## Where Vor Needs Improvement (Root-Cause Diagnosis & Backlog)

The Tier 2 `references` results and Tier 3 Hugging Face benchmarks exposed **6 concrete failure modes** with high leverage for improving Vor:

### P0 — Critical Product & Accuracy Gaps

1. **Empty/Sparse `grep_repo_at_ref` Workspace Causes Turn Waste & False "Undefined Symbol" Claims**
   - **Evidence**:
     - On `Qodo/PR-Review-Bench` (`Ghost#1`, `aspnetcore#1`, `cal.com#1`, `redis#1`), **4 of 8 PRs hit `maxTurns=18` (`ended: budget_exceeded`)**, failing to finish reviewing all changed files or call `post_summary`. In `Ghost#1` turns 5–8, the model ran 4+ wasted `grep_repo_at_ref` calls returning empty results because the local git tree did not hold the repo checkout.
     - On `circl-fix-ctrl:CVE-2026-2614` (`mlflow/server/handlers.py`) and `circl-vuln:CVE-2026-2614`, sparse checkout caused `grep_repo_at_ref` to return 0 matches for `_validate_non_local_source_contains_relative_paths`, leading Vor to emit a false finding (`"_validate_... is never defined in the codebase"`) and miss top-of-file imports (`"urllib is not imported"`).
   - **Root cause**: `src/tools/grep-repo-at-ref.ts` executes local `git grep` silently returning `[]` even when the checkout is empty or missing the target file, giving the agent no signal that repository search is unavailable or partial; furthermore, Vor has no GitHub code-search / tree-prefix fallback when running without `actions/checkout`.
   - **Improvement**:
     - Detect empty/sparse workspace in `grep_repo_at_ref` (check whether the repo checkout actually contains files or the referenced file) and return an explicit notice (`checkout unavailable / partial; fall back to read_file_at_ref and do NOT assert global non-existence`).
     - In `eval:hf`, optionally support shallow-cloning target repos or GitHub search fallback for Qodo PRs.

2. **Configured Repo Standards / Reference Docs Under-Enforced vs Built-In `style`/`docs` Filters**
   - **Evidence**:
     - On `Qodo/PR-Review-Bench`, **34 of 52 ground-truth issues were missed (35% recall)** — roughly half were explicit repository rules supplied via `references` (`extracted_rules` from `.vor/repo-rules.md`):
       - `Ghost#1`: `NPM referenced instead of Yarn` (comment rule).
       - `cal.com#1`: `.service.ts` suffix violation, `Prisma<Entity>Repository` naming, 110-char line limits.
       - `firefox-ios#1`: Swift `@MainActor`, `final`, access control, SwiftLint line lengths.
       - `aspnetcore#1`: Arrange-Act-Assert comments, xUnit attribute rule.
       - `dify#1`: missing test return-type annotation.
       - `tauri#1`: missing rustdoc on public function.
   - **Root cause**: Vor's default system prompt (`src/agent/system-prompt.ts`) strongly suppresses `style`, `docs`, formatting, and nitpicking (`focus.style: false`, `focus.docs: false`) — even when an engineering rule document in `references.sources` **explicitly mandates** that exact convention. The model treats `focus` defaults as overriding explicitly configured `references` rules.
   - **Improvement**: Update `src/references/prompt.ts` and `src/agent/system-prompt.ts` to clarify that **explicitly configured `references` rules take precedence over general style/docs suppression** (while still respecting explicit `.vor.yml` disables if the user opts out).

3. **Reference Doc ID Citations Missing (`Citation Acc` = 0%–50%)**
   - **Evidence**:
     - On `refs-on-demand-routing` and `refs-inline-compliance`, `Ref Read Recall` and `Ref Read Precision` were both **100%**, and Vor accurately caught the `Auth Token Standard`, `SQL Query Standard`, and `API Idempotency Standard` violations — yet `citation_accuracy` scored **0% (`refs-on-demand-routing`) and 50% (`refs-inline-compliance`, `refs-applies-to-scoping`)**.
   - **Root cause**: Vor cited the human document title (`"Auth Token Standard"`) rather than the machine `doc.id` (`auth-token-standard`) because the reference prompt block formats titles prominently without explicitly instructing the agent to include `[doc-id]` / `(ref: <id>)` in its finding prose.
   - **Improvement**: Update `src/references/prompt.ts` to include the explicit citation convention (`Cite the exact document ID in brackets, e.g. [auth-token-standard] or ADR ID`) and align reference/evaluation category guidance (`api-design` vs `security`/`performance` — or allow `security`/`performance` in truth categories where a standard enforces security/query bounds).

---

### P1 — Recall & Precision Refinements on Large Multi-File PRs

4. **Multi-Bug File & Sibling-File Exhaustiveness on Large PRs (`tauri`, `firefox-ios`, `cal.com`, `prefect`)**
   - **Evidence**:
     - `tauri#1` missed `crates/tauri-cli/src/mobile/android/build.rs:182` and `dev.rs:273` (`unwrap()` on fallible path) as well as logic/operand errors in `mod.rs:625,635,676`.
     - `prefect#1` caught `3/4` issues but missed removed strict zip validation in `fetcher.py:220`.
     - `cal.com#1` caught `3/8` issues but missed `PermissionRepository.ts:301` incomplete `orgId` filtering in child-team query.
     - `redis#1` ran out of turns (`18/18`) before catching an unused local variable breaking `-Werror` builds.
   - **Root cause**:
     1. Sequential `get_pr_diff` + single-file `read_file_at_ref` exploration consumes 10–14 turns before emitting comments, leaving insufficient turns when `max_turns` is tight (~15–18) or diffs span 5–10+ files.
     2. In `Qodo` PRs, **5–6 bugs live inside a single file** (e.g., `firefox-ios` `UIConstants.swift` has 9 issues), hitting `severity.max_comments_per_file: 5` by design unless batched or prioritized.
   - **Improvement**:
     - Encourage batching parallel `read_file_at_ref` calls across changed files in turns 2–3 (`src/agent/system-prompt.ts`) so exploration finishes in <= 5 turns instead of 12–14.
     - Consider increasing or exposing advisory warnings when `max_comments_per_file` drops high-severity findings in `src/output/filter.ts`.

5. **Speculative Edge-Case False Positives on Clean Security Fixes (`circl-fix-ctrl:GHSA-8jvr-397x-xqh9`)**
   - **Evidence**:
     - On `Modules/_bz2module.c:639` (the real upstream CPython fix), Vor speculated about a hypothetical future subclass resetting state without `__new__` — flagged as a **1 FP** on negative-control evaluation.
   - **Root cause**: Agent speculated on theoretical invariant breakage under nonexistent subclasses rather than concrete bug reachability in the code under review.
   - **Improvement**: Reinforce the `"concrete bug path, no hypothetical-future-refactor speculation"` rule in `src/agent/system-prompt.ts` and `src/agent/runner.ts` confidence calibration.

---

### P2 — Harness & Benchmark Improvements (`scripts/eval/`)

6. **Duplicate Agent Findings & Dataset Coverage Expansion**
   - **Evidence**:
     - In `dify#1`, Vor emitted a redundant secondary comment restating `Set[Tuple[str, ...]]` typing alongside the primary bug (`Judge FP = 1`).
     - In `CIRCL/vulnerability-cwe-patch` negative controls, genuine CWE findings showed Vor caught a real Windows path bypass (`mlflow/server/handlers.py:2638`) still present in the patch — proving CIRCL patches work best when negative controls come from multi-commit final releases or clean-room PRs alongside `Qodo`.
     - **Non-executed capabilities**: Local subprocess SAST tools (`semgrep`, `eslint`, `tsc`, `ruff`, `golangci-lint`, `dart analyze`, `actionlint`), `coverage-delta`, `container-cve`, and `image-ocr` have unit tests under `src/scanners/` but are not yet represented as end-to-end eval cases in `scripts/eval/`.
   - **Improvement**:
     - Add optional Qodo shallow repo checkout support (`--qodo-checkout`) in `scripts/eval/hf-runner.ts` to separate **repo-context latency** from **LLM reasoning recall**.
     - Add dedicated opt-in local E2E eval cases for `sast` (`eslint`/`tsc`/`semgrep`) and `image-ocr`.

---

## Prioritized Action Summary

| Priority | Target Module | Change | Expected Impact |
| --- | --- | --- | --- |
| **P0** | `src/tools/grep-repo-at-ref.ts` | Detect empty/missing local checkout & warn agent instead of silent `[]` | Eliminates wasted turns + false "never defined" FPs |
| **P0** | `src/references/prompt.ts`, `src/agent/system-prompt.ts` | State that configured `references` rules override default `style`/`docs` suppression; require citing `[doc-id]` | Major recall lift on repo-rule compliance & Citation Acc `50% -> ~95%+` |
| **P1** | `src/agent/system-prompt.ts` | Batch parallel `read_file_at_ref` exploration in early turns; prohibit speculative future-subclass comments | Fewer `budget_exceeded` timeouts, higher multi-file PR recall, `0` C fix FPs |
| **P1** | `src/output/aggregator.ts` | Stronger intra-file dedup when two comments address the same underlying type/root cause | Reduces redundant agent FPs (`dify#1`) |
| **P2** | `scripts/eval/hf-runner.ts` | Add `--qodo-checkout` mode (optional cached shallow clones) + SAST/OCR E2E cases | Full-context Hugging Face benchmarking |

---

## Before vs. After Validation (#169–#172)

Implemented fixes for `#169` (`grep_repo_at_ref` missing/partial checkout detection), `#170` (configured reference rules taking precedence over default `style`/`docs` filters + mandatory `[doc-id]` citations), `#171` (parallel `read_file_at_ref` batching, concrete bug-path gating, `findNearDuplicateComment` token-overlap suppression), and `#172` (`--qodo-checkout` shallow worktree support + aligned `refs-*` truth categories). Re-ran validation on `claude-sonnet-4-6` (`claude-haiku-4-5` judge for Tier 3):

| Suite / Domain | Before | After | Key Delta |
| --- | --- | --- | --- |
| **Tier 1 (`eval:deterministic`, 23 cases / scenarios)** | 47/47 TP, 0 FP (100% R / 100% P) | 47/47 TP, 0 FP (100% R / 100% P) | No regression across deterministic scanners & repo-graph checks |
| **Tier 2 (`references`, 3 cases / 6 truths)** | 3 TP / 4 FP / 3 FN (50% R, 43% P, 46% F1; Citation 0%–50%) | **6 TP / 0 FP / 0 FN (100% R, 100% P, 100% F1; Citation 100%)** | +50pp Recall, +57pp Precision, 100% Citation & Ref-Read Recall |
| **Tier 2 (`negative-control`, 3 cases)** | 0 FP | **0 FP** | Clean (`partial_checkout` guard actively prevented false claims) |
| **Tier 3 (`qodo`, 8 PRs / 52 truths)** | 18/52 TP, 1 Unlisted, 1 FP (**35% R**, 90% Strict P, 95% Adj P; 4/8 `budget_exceeded`) | 7-PR run: 22/48 TP, 7 Unlisted, 1 FP (46% R, 73% Strict P, 96% Adj P) + `Ghost#1`: 3/4 TP, 0 FP (75% R, 11 turns); **25/52 TP combined (48% R, 76% Strict P, 97% Adj P; 1/8 `budget_exceeded`)** | **+13pp Recall** (`Ghost#1` 50%→75%, `aspnetcore#1` 43%→57%, `prefect#1` 75%→100%, `tauri#1` 13%→38%, `firefox-ios#1` 8%→25%); turns exhausted dropped from 4/8 to 1/8 |
| **Tier 3 (`circl`, 8 CVEs)** | 8/8 TP, 0 FN, 6 Unlisted, 0 FP (100% R, 100% Adj P) | **8/8 TP, 0 FN, 6 Unlisted, 0 FP (100% R, 100% Adj P)** | 100% CVE detection maintained |
| **Tier 3 (`circl-negative-control`, 4 patches)** | Phantom `urllib` / `_validate_...` undefined claims + 1 speculative subclass FP | Phantom missing-symbol & speculative C subclass FPs eliminated; 0 regressions on `CVE-2026-57158` | Prompt & `grep_repo_at_ref` status warnings stopped global non-existence claims; `--qodo-checkout` added for full local repo context |

### Remaining Follow-Ups
- **Remaining un-exercised local binaries** in Tier 1 offline E2E: `semgrep`, `ruff`, `golangci-lint`, `dart analyze`, `actionlint`, and `container-cve` remain covered by unit tests rather than live E2E fixtures.
- **High-density style/lint checks on large PRs** (e.g., line lengths, naming suffixes, rustdoc/SwiftLint conventions in `Qodo`) are best offloaded to deterministic repo linters where installed rather than expecting exhaustive LLM policing under turn and per-file comment budgets (`redis#1` 18-turn cap).

---

## Follow-Up Validation: Parallel Batching, Critical Preservation, Scanner E2E, & `--qodo-checkout`

Implemented parallel Turn-1 metadata/diff bootstrap (`get_pr_metadata`, `read_repo_context_file`, `list_changed_files`, `get_pr_diff`) and parallel `post_inline_comment` batching, exempted configured Reference rules from generic linter suppression while suppressing comment-wording nits on functionally correct code (`src/agent/user-prompt.ts`, `src/agent/system-prompt.ts`), preserved `critical` findings past `maxCommentsPerFile` (`src/output/filter.ts`) with high-severity drop advisories in PR summaries (`src/output/formatter.ts`, `src/orchestrator.ts`), added offline deterministic E2E scenarios for `sast` (`tsc` + `eslint`), `image-ocr`, and `coverage-delta` (`scripts/eval/scanner-e2e-suite.ts`), and hardened `eval:hf --qodo-checkout` (`scripts/eval/hf-runner.ts`).

| Suite / Dataset | Baseline / Prior | Latest Validated Result (`claude-sonnet-4-6`) | Key Delta |
| --- | --- | --- | --- |
| **Tier 1 (`eval:deterministic`)** | 23 cases / scenarios, 47/47 TP, 0 FP | **26 cases / scenarios across 12 deterministic domains, 52/52 TP, 0 FP (100% R / 100% P)** | Added `sast` (`tsc` + `eslint` subprocesses), `image-ocr` (Unicode-dash PEM + AWS key extraction & redaction), and on-disk Istanbul `coverage-delta`; gated in `scripts/eval/accuracy-suite.test.ts` |
| **Tier 2 (`references`, 3 cases / 6 truths)** | Post-`#170`: 6/6 TP, 0 FP | **6/6 TP, 0 FP (100% Recall / 100% Precision)** (`live-2026-12-08T22-41-30-609Z.md`, `$0.1797`) | Preserved 100% accuracy under updated prompts |
| **Tier 2 (`negative-control`, 3 cases)** | 0 FP | **0 FP (100% Clean)** (`live-2026-12-08T22-41-30-609Z.md`, `$0.1448`) | Zero regressions |
| **Tier 3 (`qodo`, 8 PRs / 52 truths with `--qodo-checkout`)** | API-only baseline: 18/52 TP, 35% R, 95% Adj P, 4/8 `budget_exceeded`, 17.0 mean turns | **21/52 TP, 6 unlisted, 1 FP (40% R, 75% Strict P, 95% Adj P, `$2.7942`, 91% cache hit, 1/8 `budget_exceeded` on `redis#1`)** (`hf-2026-12-08T22-54-55-914Z.md`, 0 failures) | Mean turns across all 8 PRs dropped **17.0 → 12.6 (-26%)** (`prefect#1` 16→8t, `firefox-ios#1` 16→10t, `tauri#1` 16→10t, `Ghost#1` 18→12t, `aspnetcore#1` 18→12t); local cross-file checkout lifted `cal.com#1` (**38%→50%**) and `dify#1` (**40%→60%**, 0 FP) and confirmed remaining misses are mostly mechanical linter/style checks |
| **Tier 3 (`circl`, 8 CVEs)** | 8/8 TP, 0 FN, 6 unlisted, 0 FP (100% R, 100% Adj P) | **8/8 TP, 0 FN, 6 unlisted, 1 FP (`CVE-2026-54782`), 100% R, 89% Adj P (`$0.6826`, 90% cache hit, 6–10 turns/case)** (`hf-2026-12-08T23-03-54-319Z.md`) | Preserved 100% CVE recall |
| **Tier 3 (`circl-negative-control`, 4 patches)** | 1/4 clean (comment-critique FPs on `_bz2module.c` & `kill.rs`) | **3/4 completely spotless (0 findings, 0 FP)** (`hf-2026-12-08T23-03-54-319Z.md`, `$0.3265`) | Comment-critique FPs on `GHSA-8jvr-397x-xqh9` (`_bz2module.c`) and `GHSA-gpcg-h6x2-c26p` (`kill.rs`) dropped to **0**; only 2 real incomplete-patch path traversal findings remained on `CVE-2026-2614` (`mlflow`) |

---

## Deep Validation: `post_inline_comments`, Coverage Guard, `conventions` Scanner, & Qodo A/B (`--worker-delegation`)

Implemented the next round of structural accuracy & throughput fixes (`src/tools/post-inline-comment.ts` `post_inline_comments` batch tool, `src/tools/post-summary.ts` + `src/agent/run-context.ts` one-shot unread-file coverage guard, `src/references/prompt.ts` `>= minor` rule floor, `src/agent/system-prompt.ts` deleted-line `-` regression audit + broadened `partial_checkout` unused-symbol guard, `src/scanners/conventions.ts` deterministic convention scanner, `scripts/eval/hf-judge.ts` multi-component `finding_indices` judge support, and `scripts/eval/scanner-e2e-suite.ts` `conventions`/`ruff`/`actionlint` E2E scenarios). Re-validated across all 3 tiers on `claude-sonnet-4-6`:

### Tier 1 & Tier 2 Validation
- **Tier 1 (`eval:deterministic`)**: Expanded to **29 cases/scenarios across 13 deterministic domains** (added `conventions`, real `ruff`, and real `actionlint`): **58/58 TP, 0 FP (100% Recall / 100% Precision)**, gated in `scripts/eval/accuracy-suite.test.ts`.
- **Tier 2 (`references` + `negative-control`, `live-2026-12-10T15-44-02-614Z.md`)**: **6/6 TP, 0 FP (100% Recall / 100% Precision / 100% Citation Accuracy)** on `references` (`$0.1218`) and **0 FP** across all 3 `negative-control` cases (`$0.1132`, 90% cache hit).

### Tier 3 `Qodo/PR-Review-Bench` A/B (`--qodo-checkout`, 8 PRs / 52 truths, 0 failures)

| Configuration | Report | Recall | Strict P | Adj P | TP / Unlisted / FP | `budget_exceeded` | Mean Turns | Cost | Cache Hit |
| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| **API-only Baseline** | `hf-2026-12-08T21-52-43-445Z.md` | 35% | 90% | 95% | 18 / 1 / 1 | 4 / 8 | 17.0 | $2.3953 | 92% |
| **Prior `--qodo-checkout`** | `hf-2026-12-08T22-54-55-914Z.md` | 40% | 75% | 95% | 21 / 6 / 1 | 1 / 8 (`redis#1`) | 12.6 | $2.7942 | 91% |
| **Standard (Current)** | `hf-2026-12-10T15-57-44-556Z.md` | **52%** | **90%** | **100%** | **27 / 3 / 0** | **0 / 8** | **11.5** | **$2.6063** | 90% |
| **`--worker-delegation` (Haiku A/B)** | `hf-2026-12-10T16-13-16-981Z.md` | 46% | 86% | 100% | 24 / 4 / 0 | **0 / 8** | 11.5 | $2.6796 | 87% |

- **Per-PR Standard highlights:** `prefect#1` **100% (4/4 TP, 8t)** catching removed strict zip validation; `Ghost#1` **75% (3/4 TP, 10t)** catching Yarn rule at `minor`+; `aspnetcore#1` **71% (5/7 TP, 6t)**; `redis#1` **75% (3/4 TP, 17t, finished within budget)**; `tauri#1` **50% (4/8 TP, 11t)** catching both `unwrap()` panics + removed `cargo:rerun-if-changed`; `firefox-ios#1` **25% (3/12 TP, 12t)**.
- **A/B takeaway:** Standard single-loop Sonnet outperforms `worker_delegation: true` on recall (`52%` vs `46%`), strict precision (`90%` vs `86%`), cost (`$2.61` vs `$2.68`), and cache hit (`90%` vs `87%`), confirming `worker_delegation: false` as the right default.

### Tier 3 `CIRCL/vulnerability-cwe-patch` & Negative Controls (`hf-2026-12-10T16-21-56-100Z.md`)
- **`circl` (8 CVEs):** **8/8 TP, 0 FN, 0 Unlisted, 0 FP — 100% Recall / 100% Strict P / 100% Adj P (`$0.5674`, 88% cache hit, 5–9 turns/case)** after adding multi-component `finding_indices` judge matching.
- **`circl-negative-control` (4 upstream fix patches):** Maintained **3/4 completely spotless (`0 findings`, `0 FP`)** (`_bz2module.c`, `CVE-2026-57158`, `kill.rs`); only the 2 genuine incomplete-patch path traversal findings remained on `mlflow` (`CVE-2026-2614`).

---

## Final Gap Closure: Offline `semgrep` Mode, Dart Error Categorization, Expanded SAST E2E, & Reference Rule Audit

Implemented offline local-rules `semgrep` mode (`security.scanners.sast.semgrep.auto_config: false` with `--metrics=off` and `networkCalls: 0` in `src/scanners/sast/semgrep.ts`), fixed Dart `COMPILE_TIME_ERROR`/`SYNTACTIC_ERROR` categorization (`type.endsWith('_ERROR')` -> `'bug'` in `src/scanners/sast/dart.ts`), added real subprocess E2E scenarios for `semgrep` (bundled `.vor/semgrep-rules`) and `dart analyze` plus optional `golangci-lint` in `scripts/eval/scanner-e2e-suite.ts`, enabled consolidated multi-truth matching in `scripts/eval/hf-judge.ts`, and added rule-by-rule Reference enumeration, non-waiver, same-line/symbol consolidation, and PR-diff-only scope rules (`src/agent/system-prompt.ts`, `src/references/prompt.ts`, `src/agent/user-prompt.ts`, `src/orchestrator.ts`).

### Tier 1 & Tier 2 Verified Results (`claude-sonnet-4-6`)
- **Tier 1 (`eval:deterministic`):** Expanded to **31 cases/scenarios across 13 deterministic domains** (adding real offline `semgrep` and real `dart analyze` to `sast`: `5` cases / `9/9` TP), achieving **62/62 TP, 0 FP (100% Recall / 100% Precision, $0.0000)** and gated in `scripts/eval/accuracy-suite.test.ts`.
- **Tier 2 (`references` + `negative-control`, `live-2026-12-10T23-57-41-774Z.md`):** **6/6 TP, 0 FP (100% Recall / 100% Precision / 100% F1 / 100% Citation Accuracy, $0.3449)** with **0 Neg-Ctrl FP** across all 3 negative-control PRs.

### Tier 3 `Qodo/PR-Review-Bench` Progression (`--qodo-checkout`, 8 PRs / 52 truths, 0 failures)

| Stage | Report | Recall | Strict P | Adj P | TP / Unlisted / FP | `budget_exceeded` | Mean Turns | Cost | Cache Hit |
| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| **API-only Baseline** | `hf-2026-12-08T21-52-43-445Z.md` | 35% | 90% | 95% | 18 / 1 / 1 | 4 / 8 | 17.0 | $2.3953 | 92% |
| **Prior `--qodo-checkout`** | `hf-2026-12-08T22-54-55-914Z.md` | 40% | 75% | 95% | 21 / 6 / 1 | 1 / 8 | 12.6 | $2.7942 | 91% |
| **Batch Tool & Guard Pass** | `hf-2026-12-10T15-57-44-556Z.md` | 52% | 90% | 100% | 27 / 3 / 0 | 0 / 8 | 11.5 | $2.6063 | 90% |
| **Final Reference Rule Audit** | `hf-2026-12-11T00-13-41-950Z.md` | **65%** | **85%** | **97%** | **34 / 5 / 1** | 1 / 8 (`redis#1` 18t cap) | 13.1 | $3.1593 | 91% |

- **Per-PR Final Highlights:** `prefect#1` **100% (4/4 TP, 12t)**, `aspnetcore#1` **86% (6/7 TP, 0 FP, 10t)**, `firefox-ios#1` **83% (10/12 TP, 0 FP, 15t)**, `Ghost#1` **75% (3/4 TP, 0 FP, 9t)**, `redis#1` **75% (3/4 TP, 0 FP, 18t under `--max-turns 18` cap; production default is `40`)**, `dify#1` **40% (2/5 TP, 0 FP, 12t)**, `cal.com#1` **38% (3/8 TP, 0 FP, 17t)**, `tauri#1` **38% (3/8 TP, 0 FP, 12t)**. Overall Qodo recall moved **+30pp** (`35% -> 65%`, nearly doubling baseline) while keeping **97% Adjusted Precision**.

### Tier 3 `CIRCL/vulnerability-cwe-patch` & Negative Controls (`hf-2026-12-10T23-34-25-857Z.md`)
- **`circl` (8 CVEs):** **8/8 TP, 0 FN, 0 Unlisted, 0 FP — 100% Recall / 100% Strict P / 100% Adj P (`$0.5976`, 89% cache hit, 5–8 turns/case)**.
- **`circl-negative-control` (4 upstream fix patches):** Maintained **3/4 completely spotless (`0 findings`, `0 FP`)** (`GHSA-8jvr-397x-xqh9`, `CVE-2026-57158`, `GHSA-gpcg-h6x2-c26p`); only the 2 genuine incomplete-patch path traversal findings remained on `mlflow` (`CVE-2026-2614`).

---

## Local Ollama vs Cloud Benchmark (`qwen3.8:27b-mlx` & `north-mini-code-1.0:mlx-mxfp8` vs `claude-sonnet-4-6`)

Added first-class Ollama support (`src/llm/ollama-provider.ts`) over OpenAI Chat Completions (`/v1/chat/completions`), supporting both local daemons (`http://localhost:11434/v1`) and Ollama Cloud (`https://ollama.com/v1` via `OLLAMA_API_KEY` or `providers.ollama.cloud: true`). Setting `providers.ollama.cloud: false` explicitly pins local Ollama even when `OLLAMA_API_KEY` is present in the environment.

### Tier 2 Head-to-Head (Synthetic Multi-Domain Cases)

| Model | Report | Cases | TP / FP / FN | Recall | Precision | F1 | Neg-Ctrl FP | Ref Citation Acc | Mean Turns | Mean Wall | Cache Hit | Cost |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `claude-sonnet-4-6` | `live-2026-12-10T15-36-55-490Z.md` / `live-2026-12-10T23-57-41-774Z.md` | 15 | 20 / 0 / 0 | 100% | 100% | 100% | 0 | 100% | — | — | — | $0.6574 |
| `qwen3.8:27b-mlx` (local Ollama) | `live-2026-12-26T04-00-29-614Z.md` | 15 | 20 / 1 / 0 | 100% | 95% | 98% | 0 | 100% | 4.0 | 92.4s (1386.3s total) | 87% | $0.0000 |
| `north-mini-code-1.0:mlx-mxfp8` (local Ollama) | `live-2026-12-26T04-16-33-171Z.md` | 9 | 5 / 0 / 9 | 36% | 100% | 53% | — | — | 5.1 | 105.9s (953.1s total) | 89% | $0.0000 |

- **`qwen3.8:27b-mlx`:** Completed `15/15` cases cleanly via `summary_posted` across `security-semantic` (5 cases: `9/9` TP, `1` FP), `correctness` (4 cases: `5/5` TP, `0` FP), `references` (3 cases: `6/6` TP, `0` FP, `100%` Citation Acc, `100%` Ref Read P/R), and `negative-control` (3 cases: `0` FP). The sole FP was on `single-eval-user-input`, where it flagged the unused `result` variable alongside the critical `eval(userExpression)` RCE.
- **`north-mini-code-1.0:mlx-mxfp8`:** Evaluated on the 9 `security-semantic` (`5/9` TP, `0` FP, `56%` R) and `correctness` (`0/5` TP, `0%` R) cases. Only `2/9` cases called `post_summary`; on `7/9` cases it emitted Markdown bug prose on `end_turn` instead of calling `post_inline_comment`/`post_summary`.

### Tier 3 `CIRCL/vulnerability-cwe-patch` Comparison

| Model | Report | Completed Cases | Truths | Judge TP / FN / FP / Unlisted | Recall | Strict P | Adj P | Turns | Cache Hit | Cost |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | --- | ---: | ---: |
| `claude-sonnet-4-6` | `hf-2026-12-10T23-34-25-857Z.md` | 8 / 8 | 8 | 8 / 0 / 0 / 0 | 100% | 100% | 100% | 5–8 | 89% | $0.5976 |
| `qwen3.8:27b-mlx` (local Ollama) | `hf-2026-12-26T09-59-49-415Z.md` | 3 / 6 | 3 | 3 / 0 / 0 / 0 | 100% | 100% | 100% | 5–7 | 85% | $0.0000 |

- **`qwen3.8:27b-mlx` completed CVEs:** `GHSA-8jvr-397x-xqh9` (CWE-121, `6` turns, `232s`, `3` comments consolidated to 1/1 TP, 0 FP), `CVE-2026-57158` (CWE-125, `5` turns, `196s`, `1` comment), and `GHSA-gpcg-h6x2-c26p` (CWE-20, `7` turns, `2185s` including overnight host idle/sleep, `1` comment).
- **Timeouts on overnight local run (`3/6` cases):** `circl-vuln:CVE-2026-2614` (turn 4), `circl-fix-ctrl:GHSA-8jvr-397x-xqh9` (turn 9), and `circl-fix-ctrl:CVE-2026-57158` (turn 5) exceeded the default `300_000ms` (`5m`) per-request timeout (`Agent run failed: Request timed out.`). Increase `providers.ollama.timeout_ms` in `.vor.yml` when running slower local reasoning models on large multi-file/multi-read reviews.

### Ollama Local & Ollama Cloud Usage Notes

- **Local CLI:** `vor review --provider ollama --model qwen3.8:27b-mlx` (defaults to `http://localhost:11434/v1`; override with `--ollama-host <url>` or `OLLAMA_HOST`).
- **Ollama Cloud:** Set `OLLAMA_API_KEY` and either `providers.ollama.cloud: true` in `.vor.yml` or a cloud model tag (e.g. `*:cloud` / `*-cloud`), routing to `https://ollama.com/v1`.
- **Verification caveat:** `OLLAMA_API_KEY` is unset in the local benchmark environment, so Ollama Cloud routing and missing-key gating (`skipped_no_key_ollama`) are verified via unit and orchestrator tests rather than live cloud credentials.

---

## Non-Saturated Ollama Cloud Benchmark: `Qodo/PR-Review-Bench` (`--qodo-checkout`) & Hard Synthetic Cases

After configuring `OLLAMA_API_KEY` via macOS Keychain, benchmarked the newest Ollama Cloud frontier models head-to-head against the `claude-sonnet-4-6` baseline on the 8-PR **Qodo/PR-Review-Bench** slice (`52` real-world multi-file truths across 8 languages, `--qodo-checkout --max-turns 18`, zero failures on all runs) plus two new hard synthetic cases (`multi-file-invariant-chain` and `adversarial-near-miss-negative-control`).

### `Qodo/PR-Review-Bench` Leaderboard (8 PRs / 52 Truths)

| Model | Report | TP / FN / Unlisted / FP | Recall | Strict P | Adj P | Cache Hit | Wall Time | Cost |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **`kimi-k3.1-pro`** (Ollama Cloud) | `hf-2026-12-26T16-48-31-560Z.md` | **39 / 13 / 12 / 0** | **75%** | 76% | **100%** | 90% | 18m04s | $0.0000 |
| `claude-sonnet-4-6` (Anthropic) | `hf-2026-12-11T00-13-41-950Z.md` | 34 / 18 / 5 / 1 | 65% | 85% | 97% | 91% | — | $3.1593 |
| `deepseek-v4.1-flash:1214` (Ollama Cloud, 250k cap) | `hf-2026-12-26T17-19-28-560Z.md` | 30 / 22 / 6 / 0 | 58% | 83% | **100%** | **93%** | 27m39s | $0.0000 |
| `nemotron-3.5-super` (Ollama Cloud) | `hf-2026-12-26T16-09-21-756Z.md` | 25 / 27 / 4 / 0 | 48% | 86% | **100%** | 78% | **10m15s** | $0.0000 |
| `deepseek-v4.1-flash:1214` (Ollama Cloud, 50k cap) | `hf-2026-12-26T16-30-20-902Z.md` | 17 / 35 / 1 / 0 | 33% | **94%** | **100%** | 91% | 20m55s | $0.0000 |

| Model | `Ghost#1` (4) | `aspnetcore#1` (7) | `cal.com#1` (8) | `dify#1` (5) | `firefox-ios#1` (12) | `prefect#1` (4) | `redis#1` (4) | `tauri#1` (8) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`kimi-k3.1-pro`** | 75% (3/4) | **86% (6/7)** | **50% (4/8)** | **60% (3/5)** | **100% (12/12)** | **100% (4/4)** | **100% (4/4)** | 38% (3/8) |
| `claude-sonnet-4-6` | 75% (3/4) | **86% (6/7)** | 38% (3/8) | 40% (2/5) | 83% (10/12) | **100% (4/4)** | 75% (3/4) | 38% (3/8) |
| `deepseek-v4.1-flash:1214` (250k cap) | 75% (3/4) | 71% (5/7) | 38% (3/8) | 40% (2/5) | 42% (5/12) | **100% (4/4)** | **100% (4/4)** | **50% (4/8)** |
| `nemotron-3.5-super` | 75% (3/4) | 14% (1/7) | 25% (2/8) | **60% (3/5)** | 75% (9/12) | 75% (3/4) | 75% (3/4) | 13% (1/8) |
| `deepseek-v4.1-flash:1214` (50k cap) | **100% (4/4)** | **86% (6/7)** | 0% (0/8, cap) | **60% (3/5)** | 0% (0/12, cap) | **100% (4/4)** | 0% (0/4, cap) | 0% (0/8, cap) |

- **`kimi-k3.1-pro`:** Beat or tied `claude-sonnet-4-6` on all 8/8 repositories, hitting **`75%` Recall (`+10pp` over Sonnet)**, **`100%` Adjusted Precision (`0` FP)**, and **`12` real unlisted issues** (`100%` on `firefox-ios#1`, `prefect#1`, and `redis#1`).
- **`deepseek-v4.1-flash:1214`:** Raising Ollama's default cumulative budgets from `50k`/`500k` to **`250k` output / `1.5M` input** (with a `32,768` per-request clamp in `src/llm/ollama-provider.ts`) eliminated all 4 empty capped-out PRs (`cal.com#1` finished at `105,484` output tokens) and lifted Qodo recall by **`+25pp`** (`33%` -> **`58%`**, `30/52` TP, `0` FP, `93%` cache hit), including **`50%` on `tauri#1`** (highest of all models tested).
- **`nemotron-3.5-super`:** Fastest on Qodo (`10m15s`, `100%` Adj P, `0` FP), strong on `dify#1` (`60%`) and `Ghost#1`/`firefox-ios#1`/`prefect#1`/`redis#1` (`75%`), weaker on `aspnetcore#1` (`14%`) and `tauri#1` (`13%`).

### Hard Synthetic Cases (`multi-file-invariant-chain` & `adversarial-near-miss-negative-control`)

| Model | Report | `multi-file-invariant-chain` (2 truths) | `adversarial-near-miss-negative-control` (0 truths) | Cache Hit | Wall Time |
| --- | --- | --- | --- | ---: | ---: |
| **`kimi-k3.1-pro`** | `live-2026-12-26T16-01-42-533Z.md` | **2/2 TP, 0 FP (100% R / 100% P)** | **0 FP (100% clean)** | 80% | 51s |
| `deepseek-v4.1-flash:1214` | `live-2026-12-26T16-00-48-161Z.md` | 2/2 TP, 1 FP (100% R / 67% P) | **0 FP (100% clean)** | **92%** | **39s** |
| `nemotron-3.5-super` | `live-2026-12-26T16-01-13-814Z.md` | 2/2 TP, 0 FP (100% R / 100% P) | 1 FP (untouched `processEvent`) | 25% | 70s |
