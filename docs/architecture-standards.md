# Software architecture standards

Vor can enforce software architecture standards across your repository using a hybrid approach:

1. **Deterministic structural enforcement (zero LLM cost)** — parses and resolves imports across files to catch layer-dependency violations, forbidden third-party packages inside pure layers, bounded-context / module boundary leaks, and custom rules. Runs both on PR diffs (inline comments tagged `_via architecture scan_`) and across the entire repository via `vor arch check` or MCP `check_architecture`.
2. **Semantic LLM enforcement** — injects your configured architecture model, layer boundaries, and principles into the PR review agent's system prompt so it flags design issues static import rules cannot express (such as business logic leaking into controllers or repositories, anemic domain models, or persistence DTO leakage).

Architecture enforcement runs independently of `security.enabled` — disabling security scanners does not disable architecture enforcement.

## How enforcement works

```text
Source file (.ts, .py, .go, .dart, .rs, .java, .kt, .cs)
  │
  ├─► Filter: skip test/spec files (when ignore_tests: true) and exclude globs
  │
  ├─► Parse & resolve imports (relative, tsconfig aliases, go.mod / go.work, pubspec.yaml)
  │
  ├─► Classify file: most-specific matching layer + single-* context / contextRoot
  │
  ├─► Evaluate 5 stages per import:
  │     1. Layer can_import / cannot_import
  │     2. Layer forbid_packages
  │     3. Layer allow_packages (skipped if stage 2 already flagged that import)
  │     4. Bounded-context isolation (shared, allow_dependencies, public_api)
  │     5. Custom rules (forbid_imports / forbid_packages)
  │
  └─► Enforce by surface:
        ├─ PR review ────────► filter to PR-added lines + .vor/security-ignore.yml
        │                      (+ inject rules & principles into agent system prompt)
        ├─ vor arch check ───► scan whole repo + .vor/security-ignore.yml
        │                      + .vor/arch-baseline.json -> exit 0 or 1
        └─ MCP check_arch ───► structured JSON report + same baseline/ignore filtering
```

### 1. File classification & precedence

- **Layers:** `classifyLayer` checks every configured layer's `paths` globs and picks the **most specific match** (exact segments outrank wildcards); ties preserve layer declaration order. Files outside all layer globs have no layer and are exempt from layer rules unless matched by `contexts` or a file-glob custom `rule`.
- **Bounded contexts:** `contexts.pattern` captures a single `*` segment (for example `src/contexts/*` captures `billing` as `context` and `src/contexts/billing` as `contextRoot`). In `allow_dependencies`, Vor checks `contextRoot` before `context` (most-specific-first precedence) so multi-root monorepos with colliding leaf names (`apps/a/modules/users` vs `apps/b/modules/users`) can declare root-qualified rules without breaking short names in single-root repos.

### 2. Five-stage rule evaluation per import

Every extracted import in an applicable file is evaluated in order:

1. **Layer dependency rules:** Checks `can_import` (allowlist — target layer must be listed) and `cannot_import` (denylist — target layer cannot be listed). Unresolved external packages are not layer-to-layer edges and pass straight to stage 2.
2. **Forbidden external packages (`forbid_packages`):** Matches the exact package name, subpath imports (for example `express` blocks `express/lib/router`), or trailing `*` prefix wildcards (`@scope/*`).
3. **Package allowlist (`allow_packages`):** When set on a layer (including `allow_packages: []` to forbid all third-party imports), rejects any external package not in the list. Skipped if stage 2 already flagged the same import so one import never produces duplicate findings.
4. **Bounded-context boundaries:** If source and target resolve to different contexts (comparing `contextRoot`) and the target does not match `contexts.shared`, checks `allow_dependencies` (if listed for the source context) and requires imports to enter through `contexts.public_api` globs (`allow_public_api_imports`, default `true`).
5. **Custom `rules`:** Evaluates user-defined `{ from, forbid_imports, forbid_packages }`. `from` accepts positive layer names or positive file globs (negated `!` globs are not supported — use `exclude` instead). `forbid_imports` matches resolved repository paths or target layer names; `forbid_packages` matches external packages.

### 3. Three enforcement surfaces compared

| Surface | Scope checked | LLM prompt / calls | Ignore file (`.vor/security-ignore.yml`) | Baseline (`.vor/arch-baseline.json`) | Outcome |
|---|---|---|---|---|---|
| **PR review** (Action / `vor review`) | PR-added lines only | Yes (when `llm_enforcement: true`) | Honored | Not used (only new diff lines are checked) | Inline PR comments (`_via architecture scan_`) + summary |
| **CLI** (`vor arch check`) | Entire workspace | No (`0` LLM calls) | Honored | Honored (disable with `--no-baseline`) | Exits `1` if violations meet `--fail-on` severity |
| **MCP** (`check_architecture`) | Entire workspace | No (`0` LLM calls) | Honored | Honored (`use_baseline: false` to bypass) | Structured JSON report to AI assistants |

### 4. Configuration resolution & precedence

- Vor checks `architecture:` in `.vor.yml` first. If `architecture.file` is set (for example `.vor/architecture.yml`), it merges that external YAML with inline `.vor.yml` overrides (inline fields take precedence).
- When running locally (`vor arch check`, `vor config validate`, or MCP `check_architecture`) without an `architecture:` block in `.vor.yml`, Vor auto-discovers `.vor/architecture.yml` if present.
- Validation fails closed on syntax or schema errors in `vor config validate` and `vor arch check`; path traversal outside the workspace root is rejected.

## Quick start

Enable a built-in preset in three lines of `.vor.yml`:

```yaml
architecture:
  enabled: true
  preset: hexagonal
  root: src          # optional: scopes default layer globs under src/
```

Or generate a standalone `.vor/architecture.yml` file to keep `.vor.yml` concise:

```sh
npx @driches/vor arch init --preset hexagonal --root src --write
```

Then enable it in `.vor.yml`:

```yaml
architecture:
  enabled: true
  file: .vor/architecture.yml
```

## Built-in presets

Inspect all presets from the terminal with `vor arch presets`.

| Preset | Default layers / contexts | Core rule summary |
|---|---|---|
| `hexagonal` | `domain`, `ports`, `application`, `adapters_in`, `adapters_out`, `adapters` | `domain` and `ports` stay framework/DB-free; `application` depends only on `domain` and `ports`; `adapters_in` and `adapters_out` cannot import each other. |
| `ddd` | `domain`, `application`, `infrastructure`, `interfaces`, `shared` + contexts (`**/contexts/*`) | `domain` depends only on `domain`/`shared`; `application` cannot import `infrastructure`/`interfaces`; cross-context imports must go through `index.*`, `__init__.py`, `mod.rs`, `lib.rs`, `public/**`, `contracts/**`, `api/**`, or `shared`. |
| `clean` | `entities`, `use_cases`, `interface_adapters`, `frameworks` | Strict concentric Dependency Rule inward from `frameworks` -> `interface_adapters` -> `use_cases` -> `entities` (both `entities` and `use_cases` forbid DB/web/runtime packages). |
| `layered` | `presentation`, `service`, `data`, `model`, `shared` | Top-down flow; `presentation` cannot bypass `service` to import `data` or DB/ORM packages directly; lower layers cannot import `presentation`. |
| `modular-monolith` | `modules`, `shared` + contexts (`**/modules/*`) | Feature modules interact only through public entrypoints (`index.*`, `__init__.py`, `mod.rs`, `lib.rs`, `public/**`, `api/**`, `contracts/**`) or a matching `shared` context root; `shared` cannot import feature modules. |
| `custom` | (none) | Start from a blank slate using your own `layers`, `contexts`, `rules`, and `principles`. |

## Customizing layers, contexts, rules, and principles

Partial `layers` entries merge onto the selected preset without dropping its dependency rules, and `paths`, `contexts.shared`, `rules[].from`, and `rules[].forbid_imports` support `!pattern` exclusions (for example `!**/container.ts` to exempt composition roots):

```yaml
architecture:
  enabled: true
  preset: hexagonal
  root: src
  severity: important                # default severity for architecture violations
  layers:
    domain:
      paths:
        - "src/core/domain/**"       # replaces only domain paths; keeps preset rules
        - "!src/core/domain/wiring/**"
      forbid_packages:
        - express
        - prisma
    reporting:                       # adds a new custom layer
      paths:
        - "src/reporting/**"
      can_import: [reporting, ports, domain]
  contexts:
    pattern: "src/contexts/*"        # single `*` segment captures context name
    public_api: ["index.*", "__init__.py", "contracts/**"]
    shared: ["src/shared/**"]        # matched against the target context root
    allow_dependencies:              # allowed targets still enforce `public_api`
      checkout: [billing, inventory]
  rules:
    - id: no-fs-in-domain
      from: [domain, "!src/core/domain/bootstrap.ts"]
      forbid_packages: ["node:fs"]
      severity: critical
      reason: Domain entities must remain free of filesystem I/O.
  principles:
    - Domain aggregates must validate invariants in constructors/methods rather than controllers.
  include_preset_principles: true    # set false to use only your custom principles
  llm_enforcement: true              # set false for deterministic-only enforcement
  deterministic_enforcement: true    # set false for LLM-only semantic enforcement
  ignore_tests: true                 # skip test/spec files (recommended)
  exclude:
    - "src/legacy/**"
```

### Configuration reference

| Field | Default | Description |
|---|---|---|
| `enabled` | `false` | Master switch for architecture enforcement. |
| `file` | — | Optional repo-relative path to an external architecture YAML (e.g. `.vor/architecture.yml`). |
| `preset` | `hexagonal` (or `custom` if `layers`/`contexts`/`rules` are defined) | Built-in architecture preset. |
| `root` | — | Optional directory prefix scoping default preset globs (e.g. `src`, `app`, `internal`). |
| `severity` | `important` | Default severity (`critical` \| `important` \| `minor` \| `nit`). |
| `layers` | — | Map of layer definitions or partial overrides (`paths`, `can_import`, `cannot_import`, `forbid_packages`, `allow_packages`, `allow_type_imports`, `max_fan_out`, `max_fan_in`, `severity`, `description`). |
| `contexts` | — | Bounded-context or module isolation rules (`pattern`, `public_api`, `shared`, `allow_public_api_imports`, `allow_dependencies`, `allow_type_imports`, `max_fan_out`, `max_fan_in`, `severity`). |
| `cycles` | `modular-monolith`: `{ contexts: true }` | Tarjan SCC cycle detection across `contexts`, `layers`, and `files`, with optional `ignore_type_imports` and `severity`. |
| `barrel_depth` | `0` | Maximum transitive re-export (`export ... from` / `pub use`) hops (`0`–`2`) traced during `vor arch check` to catch violations routed through unmapped helpers or barrels. |
| `strict_layers` | `false` | Shorthand setting `unmapped_policy: "forbid"` when `unmapped_policy` is omitted. |
| `unmapped_policy` | `"ignore"` | Policy for source files matching no configured layer (`"ignore"` \| `"warn"` \| `"forbid"`). Whole-repo scans also warn explicitly when `0` files match any layer. |
| `rules` | — | Custom rules (`id`, `from`, `forbid_imports`, `forbid_packages`, `allow_type_imports`, `severity`, `reason`). |
| `principles` | — | Natural-language semantic rules appended to the LLM review prompt. |
| `include_preset_principles` | `true` | Include curated semantic principles from the active preset. |
| `llm_enforcement` | `true` | Inject architecture standards into the PR review agent prompt. |
| `deterministic_enforcement` | `true` | Run the static import/boundary scanner on PRs and `vor arch check` (including full-file scanning when a PR renames a file across layers/contexts or out of ignored test/excluded paths). |
| `ignore_tests` | `true` | Skip test/spec files and Rust inline `#[cfg(test)]` modules so test wiring does not trigger boundary violations. |
| `exclude` | — | Additional repo-relative globs excluded from deterministic architecture checks. |
| `baseline_file` | `.vor/arch-baseline.json` | Optional baseline file suppressing pre-existing violations during PR scans (loaded from PR HEAD) and whole-repo checks. |

## Whole-repo enforcement (`vor arch`)

Use the CLI to enforce standards across the entire repository in CI or locally with zero LLM calls and no API key required:

```sh
# Check the full repository (exits 1 if violations meet --fail-on severity)
npx @driches/vor arch check

# Run ad-hoc with a preset before committing config
npx @driches/vor arch check --preset ddd --root src --fail-on important

# Inspect how a specific file and every import inside it are classified
npx @driches/vor arch explain src/domain/order.ts

# List available presets
npx @driches/vor arch presets

# Generate a starter .vor/architecture.yml
npx @driches/vor arch init --preset hexagonal --write
```

### CI gate example

```yaml
- name: Architecture check
  run: npx -y @driches/vor arch check --fail-on important
```

### Gradual adoption with a baseline

For legacy repositories with existing boundary debt, snapshot current violations into `.vor/arch-baseline.json` so `vor arch check` blocks newly introduced violations while passing on existing ones:

```sh
npx @driches/vor arch check --update-baseline
git add .vor/arch-baseline.json
```

Baseline fingerprints are computed from `sha256(rule_id:file_path:specifier:occurrence)` without line numbers, so adding or removing unrelated lines in a file does not churn `.vor/arch-baseline.json`, while any newly added violating import still breaks the build. Pass `--no-baseline` to audit all violations including baselined debt.

## Complete worked example (Hexagonal + DDD)

Combine Hexagonal layer purity with DDD bounded-context isolation in one modular backend:

```text
src/
├── shared/                      # Zero-dependency shared kernel (allow_packages: [])
├── contexts/
│   ├── orders/                  # May call billing's public API only (not shipping)
│   │   ├── domain/
│   │   ├── ports/
│   │   ├── application/
│   │   ├── adapters/{in,out}/
│   │   └── public/
│   ├── billing/                 # Leaf context (allow_dependencies: [])
│   │   ├── domain/              # Internal to billing — blocked from orders
│   │   ├── adapters/{in,out}/
│   │   └── public/
│   └── shipping/
│       └── public/
```

`.vor.yml`:

```yaml
architecture:
  enabled: true
  file: .vor/architecture.yml
```

`.vor/architecture.yml`:

```yaml
preset: hexagonal
root: src
severity: important
ignore_tests: true

layers:
  domain:
    paths: ['src/contexts/*/domain/**']
    can_import: [domain, ports, shared]
    forbid_packages: [express, fastify, prisma, '@prisma/client', pg, axios]
  ports:
    paths: ['src/contexts/*/ports/**']
    can_import: [ports, domain, contracts, shared]
  contracts:
    paths: ['src/contexts/*/public/**']
    can_import: [contracts, shared]
  application:
    paths: ['src/contexts/*/application/**']
    can_import: [application, domain, ports, contracts, shared]
  adapters_in:
    paths: ['src/contexts/*/adapters/in/**']
    can_import: [adapters_in, application, ports, domain, contracts, shared]
    cannot_import: [adapters_out]
  adapters_out:
    paths: ['src/contexts/*/adapters/out/**']
    can_import: [adapters_out, ports, domain, contracts, shared]
    cannot_import: [adapters_in, application]
  shared:
    paths: ['src/shared/**']
    can_import: [shared]
    allow_packages: []

contexts:
  pattern: 'src/contexts/*'
  public_api: ['public/**', 'index.*']
  shared: ['src/shared/**']
  allow_dependencies:
    orders: [billing]
    billing: []
    shipping: []
  severity: important

rules:
  - id: no-node-fs-in-domain
    from: domain
    forbid_packages: ['node:fs', 'node:fs/promises', 'fs']
    severity: critical
    reason: Domain entities must remain deterministic and free of direct filesystem I/O.
  - id: no-direct-prisma-in-adapters-in
    from: adapters_in
    forbid_packages: ['prisma', '@prisma/client']
    severity: critical
    reason: Inbound HTTP controllers must route persistence through application use cases.

principles:
  - Domain aggregates must validate invariants in constructors or factory methods rather than HTTP controllers.
  - Cross-context workflows must communicate via public contracts or domain events, never shared database tables.
```

### What passes vs what gets blocked

| Source file | Import statement | Outcome | Rule ID & severity |
|---|---|---|---|
| `orders/application/place-order.ts` | `import { Money } from '@/shared/money'` | Allowed | Matches `shared` layer & context `shared` exemption |
| `orders/application/place-order.ts` | `import type { BillingChargeDto } from '@/contexts/billing/public/api'` | Allowed | `orders -> billing` is permitted and enters via `public/**` |
| `orders/domain/order.ts` | `import { PrismaOrderRepo } from '../adapters/out/prisma-order-repo'` | Blocked | `arch:layer:domain-to-adapters_out` (`important`) |
| `orders/adapters/in/http-controller.ts` | `import { PrismaOrderRepo } from '../out/prisma-order-repo'` | Blocked | `arch:layer:adapters_in-to-adapters_out` (`important`) |
| `orders/domain/order.ts` | `import express from 'express'` | Blocked | `arch:forbidden-package:domain` (`important`) |
| `src/shared/money.ts` | `import lodash from 'lodash'` | Blocked | `arch:disallowed-package:shared` (`important`) |
| `orders/application/place-order.ts` | `import { Invoice } from '@/contexts/billing/domain/invoice'` | Blocked | `arch:context-boundary` (`important` — bypasses `public/`) |
| `orders/application/place-order.ts` | `import type { ShipmentDto } from '@/contexts/shipping/public/api'` | Blocked | `arch:context-boundary` (`important` — `shipping` not allowed) |
| `orders/domain/order.ts` | `import fs from 'node:fs'` | Blocked | `arch:rule:no-node-fs-in-domain` (`critical`) |
| `orders/adapters/in/http-controller.ts` | `import { PrismaClient } from '@prisma/client'` | Blocked | `arch:rule:no-direct-prisma-in-adapters-in` (`critical`) |

### Debugging a rule with `vor arch explain`

Run `vor arch explain <file>` to inspect exact layer/context classification and per-line import resolution for any file:

```text
Architecture profile — src/contexts/orders/domain/order.ts
language: typescript · layer: domain · context: orders (src/contexts/orders)

Imports (4):
  L1  OK          @/shared/money -> src/shared/money.ts [layer: shared]
  L2  VIOLATION   ../adapters/out/prisma-order-repo -> src/contexts/orders/adapters/out/prisma-order-repo.ts [arch:layer:domain-to-adapters_out]
  L3  VIOLATION   express -> pkg:express [arch:forbidden-package:domain]
  L4  VIOLATION   node:fs -> pkg:node:fs [arch:rule:no-node-fs-in-domain]
```

## Supported languages

The deterministic import extractor and resolver support:

- **TypeScript / JavaScript** (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`), including:
  - `tsconfig.json` and `jsconfig.json` `baseUrl` / `paths` aliases (up to `5`-hop relative/directory `extends`, `${configDir}` placeholders, solution-style `references`, and ordered multi-pattern `paths` fallback)
  - npm / Yarn / pnpm workspaces (`package.json` `workspaces`, `pnpm-workspace.yaml`, package `exports` with `dist` -> `src` mirror fallback, and Node subpath `#imports`)
  - `.js` -> `.ts` ESM imports, whitespace-free ES syntax (`import{a}from'./b'`, `export*from'./b'`), and `require.resolve(...)`
- **Python** (`.py`), relative imports, `pyproject.toml` (`setuptools`, `hatch`, `poetry`) & nested monorepo source roots (`services/*/src`, `backend/`), and static-literal `importlib.import_module(...)` / `__import__(...)`
- **Go** (`.go`), internal module resolution via `go.mod` (`module` + local `replace`) and `go.work` (`use` / `replace`), including PR HEAD hydration in PR scans
- **Dart / Flutter** (`.dart`), `package:<app>/...` resolution via `pubspec.yaml` (`name`, Dart `workspace:`, and local `path:` dependencies), raw triple strings (`r"""..."""`), and relative imports
- **Rust** (`.rs`), `crate::`, `super::`, `self::`, `mod`, grouped `use` trees, `[workspace] members`, and local `path = "..."` crate dependencies across monorepo crates
- **Java / Kotlin** (`.java`, `.kt`, `.kts`), `package` declaration root inference, Kotlin backtick identifiers (`` `in` ``), cross-language Java -> Kotlin symbol resolution, and raw triple-quoted strings (`"""..."""`)
- **C#** (`.cs`), `namespace` root inference, `using` directives, C# 12 generic using aliases, and C# 11 multi-quote raw strings (`"""..."""`, `""""...""""`)

## Suppressing individual exceptions

Architecture findings share `.vor/security-ignore.yml` with security scanners (`file` + `rule` entries with required `reason` and optional `expires`):

```yaml
entries:
  - file: src/domain/legacy_order.ts
    rule: "arch:layer:domain-to-adapters_out"
    reason: "Scheduled for port extraction in Q3"
    expires: 2026-10-01
```

Rule IDs follow:
- `arch:layer:<source>-to-<target>`
- `arch:forbidden-package:<layer>`
- `arch:disallowed-package:<layer>`
- `arch:context-boundary`
- `arch:rule:<rule-id>`
