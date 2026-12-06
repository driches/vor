import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { classifyLayer, evaluateFileArchitecture } from './evaluator.js';
import { resolveArchitectureSpec } from './presets.js';

describe('classifyLayer', () => {
  it('picks more specific layer over parent layer regardless of order', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'hexagonal',
    });
    expect(classifyLayer('src/application/ports/order_repo.ts', spec)?.name).toBe('ports');
    expect(classifyLayer('src/application/place_order.ts', spec)?.name).toBe('application');
    expect(classifyLayer('src/adapters/in/http.ts', spec)?.name).toBe('adapters_in');
    expect(classifyLayer('src/adapters/out/pg.ts', spec)?.name).toBe('adapters_out');
    expect(classifyLayer('src/adapters/misc.ts', spec)?.name).toBe('adapters');
  });
});

describe('evaluateFileArchitecture — hexagonal', () => {
  const spec = resolveArchitectureSpec({
    ...DEFAULT_CONFIG.architecture,
    enabled: true,
    preset: 'hexagonal',
  });

  it('flags domain importing adapters_out, application, and forbidden packages', () => {
    const content = [
      "import express from 'express';",
      "import { PgRepo } from '../adapters/out/pg_repo';",
      "import { PlaceOrder } from '../application/place_order';",
      "import type { OrderRepo } from '../ports/order_repo';",
    ].join('\n');

    const violations = evaluateFileArchitecture({
      filePath: 'src/domain/order.ts',
      content,
      spec,
      resolveCtx: {},
    });

    expect(violations.map((v) => v.rule_id)).toEqual([
      'arch:forbidden-package:domain',
      'arch:layer:domain-to-adapters_out',
      'arch:layer:domain-to-application',
    ]);
    expect(violations.map((v) => v.line)).toEqual([1, 2, 3]);
  });

  it('allows adapters_in -> application -> ports -> domain and blocks adapters_in -> adapters_out', () => {
    const content = [
      "import { PlaceOrder } from '../../application/place_order';",
      "import { PgRepo } from '../out/pg_repo';",
    ].join('\n');

    const violations = evaluateFileArchitecture({
      filePath: 'src/adapters/in/http_controller.ts',
      content,
      spec,
      resolveCtx: {},
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule_id).toBe('arch:layer:adapters_in-to-adapters_out');
  });

  it('skips test files when ignore_tests is true', () => {
    const violations = evaluateFileArchitecture({
      filePath: 'src/domain/order.test.ts',
      content: "import { PgRepo } from '../adapters/out/pg_repo';",
      spec,
      resolveCtx: {},
    });
    expect(violations).toEqual([]);
  });

  it('filters violations to onlyLines when supplied (PR diff mode)', () => {
    const content = [
      "import { PgRepo } from '../adapters/out/pg_repo';",
      "import express from 'express';",
    ].join('\n');
    const violations = evaluateFileArchitecture({
      filePath: 'src/domain/order.ts',
      content,
      spec,
      resolveCtx: {},
      onlyLines: new Set([2]),
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(2);
    expect(violations[0]?.rule_id).toBe('arch:forbidden-package:domain');
  });
});

describe('evaluateFileArchitecture — ddd bounded contexts & custom rules', () => {
  it('allows public API and barrel imports across contexts, blocks internal leaks', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'ddd',
      contexts: {
        pattern: 'src/contexts/*',
        public_api: ['index.*', 'public/**', 'contracts/**', 'api/**'],
        shared: ['src/shared/**'],
        allow_dependencies: {
          orders: ['billing', 'inventory'],
        },
      },
      rules: [
        {
          id: 'no-node-fs-in-domain',
          from: 'domain',
          forbid_packages: ['node:fs'],
          severity: 'critical',
          reason: 'Domain must be pure and free of filesystem side effects.',
        },
      ],
    });

    const content = [
      "import { BillingClient } from '../../billing';",
      "import { InvoiceDto } from '../../billing/contracts/invoice';",
      "import { InvoiceEntity } from '../../billing/domain/invoice';",
      "import { AuthService } from '../../auth/public/auth';",
      "import { Money } from '../../../shared/money';",
      "import fs from 'node:fs';",
    ].join('\n');

    const violations = evaluateFileArchitecture({
      filePath: 'src/contexts/orders/application/checkout.ts',
      content,
      spec,
      resolveCtx: {},
    });

    expect(violations.map((v) => [v.line, v.rule_id])).toEqual([
      [3, 'arch:context-boundary'],
      [4, 'arch:context-boundary'],
    ]);

    const domainViolations = evaluateFileArchitecture({
      filePath: 'src/contexts/orders/domain/order.ts',
      content: "import fs from 'node:fs';",
      spec,
      resolveCtx: {},
    });
    expect(domainViolations.map((v) => v.rule_id)).toEqual([
      'arch:forbidden-package:domain',
      'arch:rule:no-node-fs-in-domain',
    ]);
    expect(domainViolations[1]?.severity).toBe('critical');
  });

  it('skips allow_packages when forbid_packages already flagged the same import', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'custom',
      layers: {
        domain: {
          paths: ['src/domain/**'],
          forbid_packages: ['express'],
          allow_packages: ['zod'],
        },
      },
    });

    const content = [
      "import express from 'express';",
      "import _ from 'lodash';",
      "import { z } from 'zod';",
    ].join('\n');

    const violations = evaluateFileArchitecture({
      filePath: 'src/domain/order.ts',
      content,
      spec,
      resolveCtx: {},
    });
    expect(violations.map((v) => [v.line, v.rule_id])).toEqual([
      [1, 'arch:forbidden-package:domain'],
      [2, 'arch:disallowed-package:domain'],
    ]);
  });

  it('flags Python `from src import infrastructure` under the ddd preset', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'ddd',
      root: 'src',
    });

    const violations = evaluateFileArchitecture({
      filePath: 'src/domain/order.py',
      content: 'from src import infrastructure\n',
      spec,
      resolveCtx: {},
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule_id).toBe('arch:layer:domain-to-infrastructure');
  });

  it('treats an empty can_import allowlist as forbidding all cross-layer imports while allowing intra-layer imports', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'custom',
      layers: {
        domain: {
          paths: ['src/domain/**'],
          can_import: [],
        },
        adapters: {
          paths: ['src/adapters/**'],
        },
      },
    });

    const content = [
      "import { Money } from './money';",
      "import { Repo } from '../adapters/repo';",
    ].join('\n');

    const violations = evaluateFileArchitecture({
      filePath: 'src/domain/order.ts',
      content,
      spec,
      resolveCtx: {},
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(2);
    expect(violations[0]?.rule_id).toBe('arch:layer:domain-to-adapters');
    expect(violations[0]?.description).toContain('`can_import: []`');
  });

  it('matches directory targets against contexts.shared, contexts.public_api, and forbid_imports', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'custom',
      contexts: {
        pattern: 'contexts/*',
        public_api: ['public/**'],
        shared: ['contexts/shared/**'],
        allow_dependencies: { orders: [] },
      },
      rules: [
        {
          id: 'no-legacy',
          from: '**',
          forbid_imports: ['src/Acme.Legacy/**'],
          reason: 'Legacy C# namespace is deprecated.',
        },
      ],
    });

    const goSharedOk = evaluateFileArchitecture({
      filePath: 'contexts/orders/order.go',
      content:
        'package orders\nimport (\n  "example.com/app/contexts/shared"\n  "example.com/app/contexts/billing/public"\n  "example.com/app/contexts/billing/internal"\n)\n',
      spec,
      resolveCtx: { goModule: 'example.com/app' },
    });
    expect(goSharedOk).toHaveLength(2);
    expect(goSharedOk.map((v) => [v.line, v.specifier, v.rule_id])).toEqual([
      [4, 'example.com/app/contexts/billing/public', 'arch:context-boundary'],
      [5, 'example.com/app/contexts/billing/internal', 'arch:context-boundary'],
    ]);

    // When cross-context dependency is permitted (or unconfigured), Go directory public_api passes while internal fails.
    const pubSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'custom',
      contexts: {
        pattern: 'contexts/*',
        public_api: ['public/**'],
        shared: ['contexts/shared/**'],
      },
    });
    const pubViolations = evaluateFileArchitecture({
      filePath: 'contexts/orders/order.go',
      content:
        'package orders\nimport (\n  "example.com/app/contexts/shared"\n  "example.com/app/contexts/billing/public"\n  "example.com/app/contexts/billing/internal"\n)\n',
      spec: pubSpec,
      resolveCtx: { goModule: 'example.com/app' },
    });
    expect(pubViolations).toHaveLength(1);
    expect(pubViolations[0]?.specifier).toBe('example.com/app/contexts/billing/internal');

    // Dotted C# directory target matches custom rule `forbid_imports: ['src/Acme.Legacy/**']`.
    const csViolations = evaluateFileArchitecture({
      filePath: 'src/Acme.Domain/Order.cs',
      content: 'namespace Acme.Domain;\nusing Acme.Legacy;\n',
      spec,
      resolveCtx: {},
    });
    expect(csViolations).toHaveLength(1);
    expect(csViolations[0]?.rule_id).toBe('arch:rule:no-legacy');
  });

  it('flags absolute Rust ::sqlx::Pool imports identically to sqlx::Pool under domain forbid_packages', () => {
    const dddSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'ddd',
      root: 'src',
    });
    const violations = evaluateFileArchitecture({
      filePath: 'src/domain/order.rs',
      content: 'use ::sqlx::Pool;\n',
      spec: dddSpec,
      resolveCtx: {},
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule_id).toBe('arch:forbidden-package:domain');
  });

  it('flags static JS/TS template-literal imports and requires under domain forbid_packages', () => {
    const dddSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'ddd',
      root: 'src',
    });
    const violations = evaluateFileArchitecture({
      filePath: 'src/domain/order.ts',
      content: 'const db = require(`pg`);\nconst app = await import(`express`);\n',
      spec: dddSpec,
      resolveCtx: {},
    });
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.rule_id)).toEqual([
      'arch:forbidden-package:domain',
      'arch:forbidden-package:domain',
    ]);
  });

  it('does not flag Python backslash-continued string examples containing forbidden import syntax', () => {
    const dddSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'ddd',
      root: 'src',
    });
    const pyContent = ['DOC = "example:\\', 'from flask import Flask', '"', ''].join('\n');
    const violations = evaluateFileArchitecture({
      filePath: 'src/domain/order.py',
      content: pyContent,
      spec: dddSpec,
      resolveCtx: {},
    });
    expect(violations).toEqual([]);
  });

  it('does not flag C# multiline verbatim strings containing using directives', () => {
    const dddSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'ddd',
      root: 'src',
    });
    const csContent = 'public class Order {\n  public string Example = @"\nusing Dapper;\n";\n}\n';
    const violations = evaluateFileArchitecture({
      filePath: 'src/domain/Order.cs',
      content: csContent,
      spec: dddSpec,
      resolveCtx: {},
    });
    expect(violations).toEqual([]);
  });

  it('enforces context boundaries across distinct module roots that share the same captured context name', () => {
    const mmSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'modular-monolith',
    });
    const content = [
      "import { secret } from '../../../b/modules/users/internal';",
      "import { usersApi } from '../../../b/modules/users/index';",
      "import { ownInternal } from './internal';",
    ].join('\n');
    const violations = evaluateFileArchitecture({
      filePath: 'apps/a/modules/users/index.ts',
      content,
      spec: mmSpec,
      resolveCtx: {},
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule_id).toBe('arch:context-boundary');
    expect(violations[0]?.line).toBe(1);
    expect(violations[0]?.title).toContain('apps/b/modules/users');
  });

  it('breaks equal-depth layer ties by declaration order without literalChars bias', () => {
    const dddSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'ddd',
      root: 'src',
    });
    const dddViolations = evaluateFileArchitecture({
      filePath: 'src/domain/interfaces/OrderRepository.ts',
      content: "import { Pool } from 'pg';\nexport const p = Pool;\n",
      spec: dddSpec,
      resolveCtx: {},
    });
    expect(dddViolations).toHaveLength(1);
    expect(dddViolations[0]?.source_layer).toBe('domain');

    const layeredSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'layered',
      root: 'src',
    });
    const layeredViolations = evaluateFileArchitecture({
      filePath: 'src/db/models/OrderRow.ts',
      content: "import { OrderController } from '../../presentation/order_controller';\n",
      spec: layeredSpec,
      resolveCtx: {},
    });
    expect(layeredViolations).toHaveLength(1);
    expect(layeredViolations[0]?.source_layer).toBe('data');
  });

  it('scopes contexts.shared to shared context roots rather than internal subfolders inside other contexts', () => {
    const mmSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'modular-monolith',
      root: 'src',
    });
    const violations = evaluateFileArchitecture({
      filePath: 'src/modules/orders/app.ts',
      content: [
        "import { money } from '../shared/money';",
        "import { secret } from '../billing/common/internal';",
      ].join('\n'),
      spec: mmSpec,
      resolveCtx: {},
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(2);
    expect(violations[0]?.rule_id).toBe('arch:context-boundary');
    expect(violations[0]?.target_context).toBe('billing');
  });

  it('allows Python __init__.py and Rust mod.rs/lib.rs as context public_api entrypoints', () => {
    const dddSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'ddd',
      root: 'src',
    });
    const pyViolations = evaluateFileArchitecture({
      filePath: 'src/contexts/orders/app.py',
      content: ['from ..billing import something', 'from ..billing.internal import secret'].join(
        '\n',
      ),
      spec: dddSpec,
      resolveCtx: {
        knownFiles: new Set([
          'src/contexts/orders/app.py',
          'src/contexts/billing/__init__.py',
          'src/contexts/billing/internal.py',
        ]),
      },
    });
    expect(pyViolations).toHaveLength(1);
    expect(pyViolations[0]?.line).toBe(2);

    const rsViolations = evaluateFileArchitecture({
      filePath: 'src/contexts/orders/app.rs',
      content: [
        'use crate::contexts::billing::PublicDto;',
        'use crate::contexts::billing::internal::SecretRepo;',
      ].join('\n'),
      spec: dddSpec,
      resolveCtx: {
        knownFiles: new Set([
          'src/lib.rs',
          'src/contexts/orders/app.rs',
          'src/contexts/billing/mod.rs',
          'src/contexts/billing/internal.rs',
        ]),
      },
    });
    expect(rsViolations).toHaveLength(1);
    expect(rsViolations[0]?.line).toBe(2);
  });

  it('honors !pattern exclusions in layer paths and custom rules[].from', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'custom',
      layers: {
        domain: {
          paths: ['src/domain/**', '!src/domain/container.ts'],
          forbid_packages: ['pg'],
        },
      },
      rules: [
        {
          id: 'no-node-fs',
          from: ['src/domain/**', '!src/domain/container.ts'],
          forbid_packages: ['node:fs'],
          reason: 'Domain code must not use node:fs directly.',
        },
      ],
    });

    const excluded = evaluateFileArchitecture({
      filePath: 'src/domain/container.ts',
      content: "import { Pool } from 'pg';\nimport fs from 'node:fs';\nexport { Pool, fs };\n",
      spec,
      resolveCtx: {},
    });
    expect(excluded).toEqual([]);

    const enforced = evaluateFileArchitecture({
      filePath: 'src/domain/order.ts',
      content: "import { Pool } from 'pg';\nimport fs from 'node:fs';\nexport { Pool, fs };\n",
      spec,
      resolveCtx: {},
    });
    expect(enforced).toHaveLength(2);
    expect(enforced.map((v) => v.rule_id)).toEqual([
      'arch:forbidden-package:domain',
      'arch:rule:no-node-fs',
    ]);
  });

  it('layered preset blocks direct DB imports in presentation while allowing express and shared->model', () => {
    const layeredSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'layered',
      root: 'src',
    });
    const controllerViolations = evaluateFileArchitecture({
      filePath: 'src/presentation/orders.ts',
      content: "import express from 'express';\nimport { PrismaClient } from '@prisma/client';\n",
      spec: layeredSpec,
      resolveCtx: {},
    });
    expect(controllerViolations).toHaveLength(1);
    expect(controllerViolations[0]?.line).toBe(2);
    expect(controllerViolations[0]?.rule_id).toBe('arch:forbidden-package:presentation');

    const sharedViolations = evaluateFileArchitecture({
      filePath: 'src/shared/mapper.ts',
      content: "import type { OrderDto } from '../models/order';\nexport type X = OrderDto;\n",
      spec: layeredSpec,
      resolveCtx: {},
    });
    expect(sharedViolations).toEqual([]);
  });

  it('honors !pattern exclusions in contexts.public_api for context-root directory imports', () => {
    const goSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'custom',
      contexts: {
        pattern: 'src/modules/*',
        public_api: ['index.*', '!**'],
      },
    });
    const violations = evaluateFileArchitecture({
      filePath: 'src/modules/orders/order.go',
      content: 'package orders\nimport "example.com/app/src/modules/billing"\n',
      spec: goSpec,
      resolveCtx: { goModule: 'example.com/app' },
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule_id).toBe('arch:context-boundary');
    expect(violations[0]?.specifier).toBe('example.com/app/src/modules/billing');
  });

  it('honors !pattern negation in custom rules[].forbid_imports', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'custom',
      layers: {
        app: { paths: ['src/app/**'] },
        infra: { paths: ['src/infra/**'] },
      },
      rules: [
        {
          id: 'no-infra-except-allowed',
          from: ['src/app/**'],
          forbid_imports: ['src/infra/**', '!src/infra/allowed.ts'],
          reason: 'App layer must not import infra directly, except the allowed gateway.',
        },
      ],
    });

    const allowed = evaluateFileArchitecture({
      filePath: 'src/app/service.ts',
      content: "import { gateway } from '../infra/allowed';\nexport const g = gateway;\n",
      spec,
      resolveCtx: {
        knownFiles: new Set(['src/app/service.ts', 'src/infra/allowed.ts']),
      },
    });
    expect(allowed).toEqual([]);

    const blocked = evaluateFileArchitecture({
      filePath: 'src/app/service.ts',
      content: "import { db } from '../infra/db';\nexport const d = db;\n",
      spec,
      resolveCtx: {
        knownFiles: new Set(['src/app/service.ts', 'src/infra/db.ts']),
      },
    });
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.rule_id).toBe('arch:rule:no-infra-except-allowed');
  });

  it('honors allow_type_imports across layers, contexts, and custom rules while blocking mixed runtime imports', () => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'custom',
      layers: {
        domain: {
          paths: ['src/domain/**'],
          can_import: [],
          forbid_packages: ['prisma'],
          allow_type_imports: true,
        },
        infra: {
          paths: ['src/infra/**'],
        },
      },
      contexts: {
        pattern: 'src/modules/*',
        public_api: ['index.*'],
        allow_type_imports: true,
      },
      rules: [
        {
          id: 'no-raw-infra',
          from: ['src/modules/**'],
          forbid_imports: ['src/infra/**'],
          allow_type_imports: true,
          reason: 'Runtime imports from infra are banned.',
        },
      ],
    });

    const knownFiles = new Set([
      'src/domain/order.ts',
      'src/infra/repo.ts',
      'src/modules/orders/app.ts',
      'src/modules/billing/internal/secret.ts',
    ]);

    const typeOnlyDomain = evaluateFileArchitecture({
      filePath: 'src/domain/order.ts',
      content:
        "import type { Repo } from '../infra/repo';\nimport type { PrismaClient } from 'prisma';\n",
      spec,
      resolveCtx: { knownFiles },
    });
    expect(typeOnlyDomain).toEqual([]);

    const mixedRuntimeDomain = evaluateFileArchitecture({
      filePath: 'src/domain/order.ts',
      content: "import { type Repo, makeRepo } from '../infra/repo';\n",
      spec,
      resolveCtx: { knownFiles },
    });
    expect(mixedRuntimeDomain).toHaveLength(1);
    expect(mixedRuntimeDomain[0]?.rule_id).toBe('arch:layer:domain-to-infra');

    const typeOnlyContextAndRule = evaluateFileArchitecture({
      filePath: 'src/modules/orders/app.ts',
      content: [
        "import type { Secret } from '../billing/internal/secret';",
        "import type { Repo } from '../../infra/repo';",
      ].join('\n'),
      spec,
      resolveCtx: { knownFiles },
    });
    expect(typeOnlyContextAndRule).toEqual([]);
  });

  it('skips Rust #[cfg(test)] inline module imports when ignore_tests is true', () => {
    const makeSpec = (ignoreTests: boolean) =>
      resolveArchitectureSpec({
        ...DEFAULT_CONFIG.architecture,
        enabled: true,
        preset: 'ddd',
        root: 'src',
        ignore_tests: ignoreTests,
      });

    const rustContent = [
      'pub struct Order;',
      '#[cfg(test)]',
      'mod tests {',
      '    use crate::infrastructure::MockRepo;',
      '    use sqlx::PgPool;',
      '}',
    ].join('\n');
    const resolveCtx = {
      knownFiles: new Set(['src/lib.rs', 'src/domain/mod.rs', 'src/infrastructure/mod.rs']),
    };

    expect(
      evaluateFileArchitecture({
        filePath: 'src/domain/mod.rs',
        content: rustContent,
        spec: makeSpec(true),
        resolveCtx,
      }),
    ).toEqual([]);

    const strictViolations = evaluateFileArchitecture({
      filePath: 'src/domain/mod.rs',
      content: rustContent,
      spec: makeSpec(false),
      resolveCtx,
    });
    expect(strictViolations.some((v) => v.rule_id === 'arch:layer:domain-to-infrastructure')).toBe(
      true,
    );
  });
});
