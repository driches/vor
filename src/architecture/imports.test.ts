import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkspaceResolveContext } from './workspace-resolve.js';
import {
  detectArchLanguage,
  extractImports,
  extractKotlinDeclarations,
  listTsConfigAliasCandidates,
  parseCargoManifest,
  parseGoModModule,
  parseGoModReplaces,
  parseGoWork,
  parsePubspecName,
  parseTsConfigContent,
  resolveImport,
  resolveImports,
  stripCLikeComments,
  stripPythonCommentsAndDocstrings,
} from './imports.js';
import { parsePyprojectRoots } from './workspaces.js';

describe('detectArchLanguage', () => {
  it('maps extensions for all supported languages', () => {
    expect(detectArchLanguage('src/a.ts')).toBe('typescript');
    expect(detectArchLanguage('src/a.mts')).toBe('typescript');
    expect(detectArchLanguage('src/a.jsx')).toBe('javascript');
    expect(detectArchLanguage('app/a.py')).toBe('python');
    expect(detectArchLanguage('pkg/a.go')).toBe('go');
    expect(detectArchLanguage('lib/a.dart')).toBe('dart');
    expect(detectArchLanguage('src/a.rs')).toBe('rust');
    expect(detectArchLanguage('src/A.java')).toBe('java');
    expect(detectArchLanguage('src/A.kt')).toBe('kotlin');
    expect(detectArchLanguage('src/A.cs')).toBe('csharp');
    expect(detectArchLanguage('README.md')).toBeNull();
  });
});

describe('comment stripping preserves line numbers', () => {
  it('strips C-like comments while keeping newlines and strings intact', () => {
    const src = [
      '// import "express"',
      '/* multi',
      '   import "prisma"',
      '*/',
      'import x from "./real"; // trailing comment',
    ].join('\n');
    const stripped = stripCLikeComments(src);
    expect(stripped.split('\n')).toHaveLength(5);
    expect(stripped).not.toContain('express');
    expect(stripped).not.toContain('prisma');
    expect(stripped).toContain('import x from "./real"');
  });

  it('strips Python comments and docstrings without shifting lines', () => {
    const src = [
      '"""',
      'import flask',
      'from sqlalchemy import Column',
      '"""',
      '# import requests',
      'from ..infra.db import Repo',
    ].join('\n');
    const stripped = stripPythonCommentsAndDocstrings(src);
    expect(stripped.split('\n')).toHaveLength(6);
    expect(stripped).not.toContain('flask');
    expect(stripped).not.toContain('requests');
    expect(stripped).toContain('from ..infra.db import Repo');
  });
});

describe('extractImports & resolveImport across languages', () => {
  it('substitutes tsconfig aliases literally and skips targets with multiple stars', () => {
    const tsconfig = { paths: { '@/*': ['invalid/*/*', 'src/*', 'fallback'] } };
    const paths = listTsConfigAliasCandidates('@/$&-file', tsconfig);
    expect(paths).toContain('src/$&-file.ts');
    expect(paths).toContain('fallback.ts');
    expect(paths.some((path) => path.startsWith('invalid/'))).toBe(false);
    const { imports } = extractImports('index.ts', "import lib from '@/$&-file';");
    const item = imports[0]!;
    expect(resolveImport(item, 'index.ts', { tsconfig })?.resolvedPath).toBe('src/$&-file');
    const knownFiles = new Set(['src/$&-file.ts']);
    expect(resolveImport(item, 'index.ts', { tsconfig, knownFiles })?.resolvedPath).toBe(
      'src/$&-file.ts',
    );
  });

  it('extracts and resolves TS/JS static, multi-line, dynamic, require, and tsconfig paths', () => {
    const src = [
      "import { Order } from './order.js';",
      'import type {',
      '  UserRepo,',
      "} from '@/adapters/out/repo';",
      "const express = require('express');",
      "const dyn = await import('../adapters/in/http');",
    ].join('\n');

    const { imports } = extractImports('src/domain/service.ts', src);
    expect(imports.map((i) => [i.specifier, i.line])).toEqual([
      ['./order.js', 1],
      ['@/adapters/out/repo', 4],
      ['express', 5],
      ['../adapters/in/http', 6],
    ]);

    const tsconfig = parseTsConfigContent(`{
      // comment
      "compilerOptions": {
        "baseUrl": ".",
        "paths": {
          "@/*": ["src/*"],
        },
      }
    }`);
    const knownFiles = new Set(['src/domain/order.ts', 'src/adapters/out/repo.ts']);
    const ctx = { tsconfig, knownFiles };
    const resolved = imports.map((i) => resolveImport(i, 'src/domain/service.ts', ctx));
    expect(resolved[0]?.resolvedPath).toBe('src/domain/order.ts');
    expect(resolved[1]?.resolvedPath).toBe('src/adapters/out/repo.ts');
    expect(resolved[2]?.packageName).toBe('express');
    expect(resolved[3]?.resolvedPath).toBe('src/adapters/in/http');
  });

  it('extracts and resolves Python relative and internal package imports', () => {
    const src = [
      'from ..adapters.db import PostgresRepo',
      'from app.infrastructure.mail import send',
      'import fastapi, sqlalchemy as sa',
    ].join('\n');
    const { imports } = extractImports('app/domain/order.py', src);
    expect(imports.map((i) => i.specifier)).toEqual([
      '..adapters.db',
      'app.infrastructure.mail',
      'fastapi',
      'sqlalchemy',
    ]);
    const resolved = imports.map((i) => resolveImport(i, 'app/domain/order.py', {}));
    expect(resolved[0]?.resolvedPath).toBe('app/adapters/db');
    expect(resolved[1]?.resolvedPath).toBe('app/infrastructure/mail');
    expect(resolved[2]?.packageName).toBe('fastapi');
    expect(resolved[3]?.packageName).toBe('sqlalchemy');
  });

  it('extracts and resolves Go grouped/single imports via go.mod', () => {
    const src = [
      'package domain',
      'import (',
      '  "net/http"',
      '  repo "github.com/acme/orders/internal/adapters/out/pg"',
      ')',
      'import "github.com/gin-gonic/gin"',
    ].join('\n');
    const { imports } = extractImports('internal/domain/order.go', src);
    const goModule = parseGoModModule('module github.com/acme/orders\ngo 1.22\n');
    const resolved = imports.map((i) => resolveImport(i, 'internal/domain/order.go', { goModule }));
    expect(resolved[0]?.packageName).toBe('net/http');
    expect(resolved[1]?.resolvedPath).toBe('internal/adapters/out/pg');
    expect(resolved[2]?.packageName).toBe('github.com/gin-gonic/gin');
  });

  it('extracts and resolves Dart package and relative imports via pubspec.yaml', () => {
    const src = [
      "import 'package:my_app/adapters/out/db.dart';",
      "import 'package:http/http.dart';",
      "import '../ports/repo.dart';",
    ].join('\n');
    const { imports } = extractImports('lib/domain/order.dart', src);
    const dartPackage = parsePubspecName('name: my_app\n');
    const resolved = imports.map((i) => resolveImport(i, 'lib/domain/order.dart', { dartPackage }));
    expect(resolved[0]?.resolvedPath).toBe('lib/adapters/out/db.dart');
    expect(resolved[1]?.packageName).toBe('http');
    expect(resolved[2]?.resolvedPath).toBe('lib/ports/repo.dart');
  });

  it('extracts and resolves Rust grouped use trees, mod, and external crates', () => {
    const src = [
      'use crate::adapters::{',
      '    out::pg_repo,',
      '    in::http_handler as handler,',
      '};',
      'use sqlx::PgPool;',
      'mod helper;',
    ].join('\n');
    const { imports } = extractImports('src/domain/order.rs', src);
    expect(imports.map((i) => [i.specifier, i.line])).toEqual([
      ['crate::adapters::out::pg_repo', 2],
      ['crate::adapters::in::http_handler', 3],
      ['sqlx::PgPool', 5],
      ['mod:helper', 6],
    ]);
    const resolved = imports.map((i) => resolveImport(i, 'src/domain/order.rs', {}));
    expect(resolved[0]?.resolvedPath).toBe('src/adapters/out/pg_repo');
    expect(resolved[1]?.resolvedPath).toBe('src/adapters/in/http_handler');
    expect(resolved[2]?.packageName).toBe('sqlx');
    expect(resolved[3]?.resolvedPath).toBe('src/domain/order/helper.rs');
  });

  it('extracts and resolves Java/Kotlin and C# imports and package/namespace roots', () => {
    const javaSrc = [
      'package com.acme.orders.domain;',
      'import com.acme.orders.infrastructure.JdbcRepo;',
      'import org.springframework.stereotype.Service;',
    ].join('\n');
    const javaParsed = extractImports('src/main/java/com/acme/orders/domain/Order.java', javaSrc);
    const javaRes = javaParsed.imports.map((i) =>
      resolveImport(i, 'src/main/java/com/acme/orders/domain/Order.java', {}, javaParsed.meta),
    );
    expect(javaRes[0]?.resolvedPath).toBe('src/main/java/com/acme/orders/infrastructure/JdbcRepo');
    expect(javaRes[1]?.packageName).toBe('org.springframework.stereotype.Service');

    const csSrc = [
      'namespace Acme.Domain;',
      'using Acme.Infrastructure.Persistence;',
      'using Microsoft.EntityFrameworkCore;',
      'using (var stream = open()) {}',
    ].join('\n');
    const csParsed = extractImports('Domain/Order.cs', csSrc);
    expect(csParsed.imports.map((i) => i.specifier)).toEqual([
      'Acme.Infrastructure.Persistence',
      'Microsoft.EntityFrameworkCore',
    ]);
    const csRes = csParsed.imports.map((i) =>
      resolveImport(i, 'Domain/Order.cs', {}, csParsed.meta),
    );
    expect(csRes[0]?.resolvedPath).toBe('Acme/Infrastructure/Persistence');
    expect(csRes[1]?.packageName).toBe('Microsoft.EntityFrameworkCore');
  });

  it('loads tsconfig.json, go.mod, and pubspec.yaml from workspaceDir', () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-ws-ctx-'));
    try {
      mkdirSync(join(ws, 'src'), { recursive: true });
      writeFileSync(
        join(ws, 'tsconfig.json'),
        '{"compilerOptions":{"baseUrl":".","paths":{"@core/*":["src/core/*"]}}}',
      );
      writeFileSync(join(ws, 'go.mod'), 'module example.com/svc\n');
      writeFileSync(join(ws, 'pubspec.yaml'), 'name: sample_app\n');
      const ctx = loadWorkspaceResolveContext(ws);
      expect(ctx.tsconfig?.paths['@core/*']).toEqual(['src/core/*']);
      expect(ctx.goModule).toBe('example.com/svc');
      expect(ctx.dartPackage).toBe('sample_app');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('ignores imports inside string and template literals while keeping template interpolations and Rust lifetimes', () => {
    const jsSrc = [
      'const example = `',
      '  import express from "express";',
      "  const q = require('fastify');",
      '`;',
      'const quoted = "import prisma from \'prisma\';";',
      "const real = `ok ${require('pg')}`;",
    ].join('\n');
    const jsImports = extractImports('src/domain/gen.ts', jsSrc).imports;
    expect(jsImports.map((i) => [i.specifier, i.line])).toEqual([['pg', 6]]);

    const goSrc = [
      'package domain',
      'const tmpl = `',
      'import "net/http"',
      '`',
      'import "context"',
    ].join('\n');
    const goImports = extractImports('internal/domain/gen.go', goSrc).imports;
    expect(goImports.map((i) => i.specifier)).toEqual(['context']);

    const rustSrc = [
      "fn hold<'a>(s: &'a str) -> &'a str { s }",
      'const EXAMPLE: &str = "use crate::adapters::db;";',
      'const RAW: &str = r#"use reqwest::Client;"#;',
      'use crate::ports::Repo;',
    ].join('\n');
    const rustImports = extractImports('src/domain/item.rs', rustSrc).imports;
    expect(rustImports.map((i) => i.specifier)).toEqual(['crate::ports::Repo']);
  });

  it('resolves submodules named in Python from-import lists and relative from-imports', () => {
    const single = extractImports('src/domain/order.py', 'from src import infrastructure');
    const resolvedSingle = resolveImports(single.imports, 'src/domain/order.py', {});
    expect(resolvedSingle[0]?.resolvedPath).toBe('src/infrastructure');

    const multi = extractImports(
      'src/domain/order.py',
      ['from src import (', '  infrastructure,', '  adapters as adm,', ')'].join('\n'),
    );
    const knownFiles = new Set([
      'src/infrastructure/__init__.py',
      'src/infrastructure/repository.py',
      'src/adapters/db.py',
    ]);
    const resolvedMulti = resolveImports(multi.imports, 'src/domain/order.py', { knownFiles });
    expect(resolvedMulti.map((r) => [r.resolvedPath, r.line])).toEqual([
      ['src/infrastructure/__init__.py', 2],
      ['src/adapters', 3],
    ]);

    const rel = extractImports('src/domain/order.py', 'from .. import infrastructure');
    const resolvedRel = resolveImports(rel.imports, 'src/domain/order.py', { knownFiles });
    expect(resolvedRel[0]?.resolvedPath).toBe('src/infrastructure/__init__.py');

    const dotted = extractImports(
      'src/domain/order.py',
      'from src.infrastructure import repository',
    );
    const resolvedDotted = resolveImports(dotted.imports, 'src/domain/order.py', { knownFiles });
    expect(resolvedDotted[0]?.resolvedPath).toBe('src/infrastructure/repository.py');
  });

  it('resolves Rust super:: and self:: from the logical module path', () => {
    const fileSrc = ['use super::super::infrastructure::Repo;', 'use self::sub::Helper;'].join(
      '\n',
    );
    const parsedFile = extractImports('src/domain/order.rs', fileSrc);
    expect(
      parsedFile.imports.map((i) => resolveImport(i, 'src/domain/order.rs', {}).resolvedPath),
    ).toEqual(['src/infrastructure/Repo', 'src/domain/order/sub/Helper']);

    const modSrc = 'use super::infrastructure::Repo;\n';
    const parsedMod = extractImports('src/domain/mod.rs', modSrc);
    expect(resolveImport(parsedMod.imports[0]!, 'src/domain/mod.rs', {}).resolvedPath).toBe(
      'src/infrastructure/Repo',
    );
  });

  it('resolves Rust item imports to the longest existing containing module', () => {
    const knownFiles = new Set([
      'src/lib.rs',
      'src/modules/orders/mod.rs',
      'src/modules/orders/internal.rs',
      'src/modules/orders/sub.rs',
      'src/modules/billing/service.rs',
      'crates/nested/src/lib.rs',
    ]);
    const ctx = { knownFiles };

    const crateSrc = [
      'use crate::modules::orders::Order;',
      'use crate::modules::orders::OrderStatus::Pending;',
      'use crate::modules::orders::internal::Secret;',
      'use crate::AppConfig;',
    ].join('\n');
    const parsedCrate = extractImports('src/modules/billing/service.rs', crateSrc);
    expect(
      resolveImports(parsedCrate.imports, 'src/modules/billing/service.rs', ctx).map(
        (r) => r.resolvedPath,
      ),
    ).toEqual([
      'src/modules/orders/mod.rs',
      'src/modules/orders/mod.rs',
      'src/modules/orders/internal.rs',
      'src/lib.rs',
    ]);

    const relSrc = [
      'use super::super::orders::Order;',
      'use super::super::orders::internal::Secret;',
    ].join('\n');
    const parsedRel = extractImports('src/modules/billing/service.rs', relSrc);
    expect(
      resolveImports(parsedRel.imports, 'src/modules/billing/service.rs', ctx).map(
        (r) => r.resolvedPath,
      ),
    ).toEqual(['src/modules/orders/mod.rs', 'src/modules/orders/internal.rs']);

    const selfSrc = 'use self::sub::Helper;\n';
    const parsedSelf = extractImports('src/modules/orders/mod.rs', selfSrc);
    expect(
      resolveImport(parsedSelf.imports[0]!, 'src/modules/orders/mod.rs', ctx).resolvedPath,
    ).toBe('src/modules/orders/sub.rs');

    const nestedSrc = 'use crate::Missing;\n';
    const parsedNested = extractImports('crates/nested/src/app.rs', nestedSrc);
    expect(
      resolveImport(parsedNested.imports[0]!, 'crates/nested/src/app.rs', ctx).resolvedPath,
    ).toBe('crates/nested/src/lib.rs');
  });

  it('resolves Rust mod declarations beneath non-dir module files rather than sibling paths', () => {
    const knownFiles = new Set([
      'src/infrastructure.rs',
      'src/domain.rs',
      'src/domain/infrastructure.rs',
      'src/domain/nested/mod.rs',
    ]);
    const ctx = { knownFiles };

    const fromDomainFile = extractImports('src/domain.rs', 'mod infrastructure;\nmod nested;\n');
    expect(
      resolveImports(fromDomainFile.imports, 'src/domain.rs', ctx).map((r) => r.resolvedPath),
    ).toEqual(['src/domain/infrastructure.rs', 'src/domain/nested/mod.rs']);

    const fromDomainMod = extractImports('src/domain/mod.rs', 'mod infrastructure;\n');
    expect(resolveImport(fromDomainMod.imports[0]!, 'src/domain/mod.rs', ctx).resolvedPath).toBe(
      'src/domain/infrastructure.rs',
    );

    const fromLib = extractImports('src/lib.rs', 'mod domain;\nmod infrastructure;\n');
    expect(resolveImports(fromLib.imports, 'src/lib.rs', ctx).map((r) => r.resolvedPath)).toEqual([
      'src/domain.rs',
      'src/infrastructure.rs',
    ]);
  });

  it('ignores JS/TS import syntax inside regex literals while preserving division and JSX', () => {
    const src = [
      'const pattern = /import express from "express"/;',
      "const fn = () => { return /require('pg')/; };",
      "const escaped = /foo\\/bar import 'fastify' [a/b]/gi;",
      "if (ok) /import 'prisma'/.test(s);",
      "const ratio = a / b; import { ok } from './ok'; const r2 = (c + d) / e;",
      "const el = <div><span>a</span>{require('pg')}<span>b</span></div>;",
      "const el2 = <Icon prop={1} /> && require('zod') && <Other prop={2} />;",
    ].join('\n');

    const imports = extractImports('src/component.tsx', src).imports;
    expect(imports.map((i) => [i.specifier, i.line])).toEqual([
      ['./ok', 5],
      ['pg', 6],
      ['zod', 7],
    ]);
  });

  it('ignores JSX text in .tsx/.jsx while preserving JSX expression containers and TS generics', () => {
    const preExample =
      'export function Doc() { return <pre>import express from "express";</pre>; }\n';
    expect(extractImports('src/Doc.tsx', preExample).imports).toEqual([]);

    const mixed = [
      "import { ok } from './ok';",
      'const id = <T,>(x: T) => x;',
      'const fn = <T extends object>(x: T) => x;',
      'export function View({ items }: { items: string[] }) {',
      '  return (',
      '    <div>',
      "      <p>Don't import \"express\" or require('fs')</p>",
      "      <button onClick={() => 1}>import 'fastify'</button>",
      "      <>import 'prisma'{require('zod')}</>",
      "      {items.map((x) => <span>{require('pg')}</span>)}",
      '    </div>',
      '  );',
      '}',
    ].join('\n');

    const extracted = extractImports('src/View.tsx', mixed).imports;
    expect(extracted.map((i) => [i.specifier, i.line])).toEqual([
      ['./ok', 1],
      ['zod', 9],
      ['pg', 10],
    ]);
  });

  it('rebases inherited paths against the child baseUrl when child overrides baseUrl without paths', () => {
    const files: Record<string, string> = {
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: {
          baseUrl: 'src/shared',
          paths: {
            '@app/*': ['*'],
          },
        },
      }),
    };

    const parsed = parseTsConfigContent(
      JSON.stringify({
        extends: './tsconfig.base.json',
        compilerOptions: {
          baseUrl: './src/infrastructure',
        },
      }),
      (rel) => files[rel] ?? null,
    );

    expect(parsed?.baseUrl).toBe('src/infrastructure');
    expect(parsed?.paths).toEqual({
      '@app/*': ['src/infrastructure/*'],
    });

    const knownFiles = new Set(['src/shared/repo.ts', 'src/infrastructure/repo.ts']);
    const imp = extractImports('src/domain/service.ts', "import { Repo } from '@app/repo';")
      .imports[0]!;
    expect(
      resolveImport(imp, 'src/domain/service.ts', { tsconfig: parsed, knownFiles }).resolvedPath,
    ).toBe('src/infrastructure/repo.ts');
  });

  it('rebases inherited tsconfig baseUrl, paths, and nested extends relative to their defining directory', () => {
    const files: Record<string, string> = {
      'config/base.json': JSON.stringify({
        extends: './common/shared.json',
      }),
      'config/common/shared.json': JSON.stringify({
        compilerOptions: {
          paths: {
            '@domain/*': ['../../src/domain/*'],
          },
        },
      }),
      'config/infra-base.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '..',
          paths: {
            '@infra/*': ['src/infrastructure/*'],
          },
        },
      }),
    };

    // Nested extends: without an overriding baseUrl, grandparent paths rebase from config/common/.
    const nested = parseTsConfigContent(
      JSON.stringify({ extends: './config/base.json' }),
      (rel) => files[rel] ?? null,
    );
    expect(nested?.baseUrl).toBeUndefined();
    expect(nested?.paths).toEqual({
      '@domain/*': ['src/domain/*'],
    });

    // Parent config sets both baseUrl and paths relative to config/.
    const infra = parseTsConfigContent(
      JSON.stringify({ extends: './config/infra-base.json' }),
      (rel) => files[rel] ?? null,
    );
    expect(infra?.baseUrl).toBe('.');
    expect(infra?.paths).toEqual({
      '@infra/*': ['src/infrastructure/*'],
    });

    const knownFiles = new Set(['src/infrastructure/repo.ts', 'src/domain/order.ts']);
    expect(
      resolveImport(
        extractImports('src/domain/service.ts', "import { Order } from '@domain/order';")
          .imports[0]!,
        'src/domain/service.ts',
        { tsconfig: nested, knownFiles },
      ).resolvedPath,
    ).toBe('src/domain/order.ts');
    expect(
      resolveImport(
        extractImports('src/domain/service.ts', "import { Repo } from '@infra/repo';").imports[0]!,
        'src/domain/service.ts',
        { tsconfig: infra, knownFiles },
      ).resolvedPath,
    ).toBe('src/infrastructure/repo.ts');

    // Single config with non-root baseUrl + paths must not double-prefix baseUrl at match time.
    const subBase = parseTsConfigContent(
      JSON.stringify({
        compilerOptions: {
          baseUrl: 'src',
          paths: {
            '@app/*': ['app/*'],
          },
        },
      }),
    );
    expect(subBase?.paths['@app/*']).toEqual(['src/app/*']);
    const { imports: subImports } = extractImports(
      'src/domain/service.ts',
      "import { UseCase } from '@app/create';",
    );
    expect(
      resolveImport(subImports[0]!, 'src/domain/service.ts', {
        tsconfig: subBase,
        knownFiles: new Set(['src/app/create.ts']),
      }).resolvedPath,
    ).toBe('src/app/create.ts');
  });

  it('selects exact match and longest-prefix tsconfig path alias regardless of declaration order', () => {
    const tsconfig = parseTsConfigContent(
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@app/*': ['src/shared/*'],
            '@app/infra/*': ['src/infrastructure/*'],
            '@app/infra/special': ['src/adapters/special.ts'],
            'a*a': ['src/overlapping/*'],
          },
        },
      }),
    );
    const knownFiles = new Set([
      'src/shared/utils/fmt.ts',
      'src/infrastructure/repo.ts',
      'src/adapters/special.ts',
    ]);
    const ctx = { tsconfig, knownFiles };
    const { imports } = extractImports(
      'src/domain/service.ts',
      [
        "import { Repo } from '@app/infra/repo';",
        "import { Special } from '@app/infra/special';",
        "import { fmt } from '@app/utils/fmt';",
        "import { short } from 'a';",
      ].join('\n'),
    );

    expect(resolveImport(imports[0]!, 'src/domain/service.ts', ctx).resolvedPath).toBe(
      'src/infrastructure/repo.ts',
    );
    expect(resolveImport(imports[1]!, 'src/domain/service.ts', ctx).resolvedPath).toBe(
      'src/adapters/special.ts',
    );
    expect(resolveImport(imports[2]!, 'src/domain/service.ts', ctx).resolvedPath).toBe(
      'src/shared/utils/fmt.ts',
    );
    expect(resolveImport(imports[3]!, 'src/domain/service.ts', ctx).resolvedPath).toBeUndefined();
    expect(resolveImport(imports[3]!, 'src/domain/service.ts', ctx).packageName).toBe('a');
  });

  it('replaces inherited tsconfig paths when a child defines compilerOptions.paths', () => {
    const baseRaw = JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@infra/*': ['src/infrastructure/*'],
        },
      },
    });
    const knownFiles = new Set(['src/infrastructure/repo.ts', 'src/shared/util.ts']);

    const childWithPaths = parseTsConfigContent(
      JSON.stringify({
        extends: './base.json',
        compilerOptions: {
          paths: {
            '@shared/*': ['src/shared/*'],
          },
        },
      }),
      (rel) => (rel === 'base.json' ? baseRaw : null),
    );
    const { imports: childImports } = extractImports(
      'src/domain/service.ts',
      ["import { Repo } from '@infra/repo';", "import { u } from '@shared/util';"].join('\n'),
    );
    const resInfra = resolveImport(childImports[0]!, 'src/domain/service.ts', {
      tsconfig: childWithPaths,
      knownFiles,
    });
    const resShared = resolveImport(childImports[1]!, 'src/domain/service.ts', {
      tsconfig: childWithPaths,
      knownFiles,
    });
    expect(resInfra.resolvedPath).toBeUndefined();
    expect(resInfra.packageName).toBe('@infra/repo');
    expect(resShared.resolvedPath).toBe('src/shared/util.ts');

    const childEmptyPaths = parseTsConfigContent(
      JSON.stringify({
        extends: './base.json',
        compilerOptions: {
          paths: {},
        },
      }),
      (rel) => (rel === 'base.json' ? baseRaw : null),
    );
    const resEmpty = resolveImport(childImports[0]!, 'src/domain/service.ts', {
      tsconfig: childEmptyPaths,
      knownFiles,
    });
    expect(resEmpty.resolvedPath).toBeUndefined();
    expect(resEmpty.packageName).toBe('@infra/repo');
  });

  it('falls back to package resolution when catch-all or alias targets do not exist in the repo tree', () => {
    const tsconfig = parseTsConfigContent(
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '*': ['src/*'],
            '@lib/*': ['src/missing/*', 'src/lib/*'],
          },
        },
      }),
    );
    const knownFiles = new Set([
      'src/domain/order.ts',
      'src/infrastructure/repo.ts',
      'src/lib/util.ts',
    ]);
    const ctx = { tsconfig, knownFiles };

    const { imports } = extractImports(
      'src/domain/order.ts',
      [
        "import express from 'express';",
        "import { Repo } from 'infrastructure/repo';",
        "import { util } from '@lib/util';",
        "import { nope } from '@lib/missing';",
      ].join('\n'),
    );

    expect(resolveImport(imports[0]!, 'src/domain/order.ts', ctx).resolvedPath).toBeUndefined();
    expect(resolveImport(imports[0]!, 'src/domain/order.ts', ctx).packageName).toBe('express');
    expect(resolveImport(imports[1]!, 'src/domain/order.ts', ctx).resolvedPath).toBe(
      'src/infrastructure/repo.ts',
    );
    expect(resolveImport(imports[2]!, 'src/domain/order.ts', ctx).resolvedPath).toBe(
      'src/lib/util.ts',
    );
    expect(resolveImport(imports[3]!, 'src/domain/order.ts', ctx).resolvedPath).toBeUndefined();
    expect(resolveImport(imports[3]!, 'src/domain/order.ts', ctx).packageName).toBe('@lib/missing');

    // Without a repo tree (API-only reviews), bare `*` never swallows external packages while explicit prefixes still resolve.
    const noTreeCtx = { tsconfig };
    expect(resolveImport(imports[0]!, 'src/domain/order.ts', noTreeCtx).packageName).toBe(
      'express',
    );
    expect(
      resolveImport(imports[0]!, 'src/domain/order.ts', noTreeCtx).resolvedPath,
    ).toBeUndefined();
    expect(resolveImport(imports[3]!, 'src/domain/order.ts', noTreeCtx).resolvedPath).toBe(
      'src/missing/missing',
    );
  });

  it('resolves C# namespaces to repo paths via namespace index and directory alignment', () => {
    const csSrc = [
      'namespace Acme.Domain;',
      'using Acme.Infrastructure;',
      'using static Acme.Infrastructure.Repository;',
      'using Microsoft.Extensions.Logging;',
    ].join('\n');

    const nestedParsed = extractImports('src/Domain/Order.cs', csSrc);
    const knownFiles = new Set(['src/Domain/Order.cs', 'src/Infrastructure/Repository.cs']);

    // Nested folder layout (`src/Domain` declaring `Acme.Domain`) resolves with and without knownFiles.
    const withFiles = resolveImport(
      nestedParsed.imports[0]!,
      'src/Domain/Order.cs',
      { knownFiles },
      nestedParsed.meta,
    );
    expect(withFiles.resolvedPath).toBe('src/Infrastructure');

    const withoutFiles = resolveImport(
      nestedParsed.imports[0]!,
      'src/Domain/Order.cs',
      {},
      nestedParsed.meta,
    );
    expect(withoutFiles.resolvedPath).toBe('src/Infrastructure');

    // `using static Ns.Type` resolves via csharpNamespaces even when file path diverges from namespace.
    const indexedStatic = resolveImport(
      nestedParsed.imports[1]!,
      'src/Domain/Order.cs',
      { csharpNamespaces: new Map([['Acme.Infrastructure', 'src/Persistence/Repository.cs']]) },
      nestedParsed.meta,
    );
    expect(indexedStatic.resolvedPath).toBe('src/Persistence/Repository.cs');

    // External framework namespaces remain package references.
    expect(
      resolveImport(
        nestedParsed.imports[2]!,
        'src/Domain/Order.cs',
        { knownFiles },
        nestedParsed.meta,
      ).packageName,
    ).toBe('Microsoft.Extensions.Logging');

    // SDK-style dotted project directory (`src/Acme.Domain/Order.cs`) maps to sibling `src/Acme.Infrastructure`.
    const dottedParsed = extractImports('src/Acme.Domain/Order.cs', csSrc);
    const dottedResolved = resolveImport(
      dottedParsed.imports[0]!,
      'src/Acme.Domain/Order.cs',
      {},
      dottedParsed.meta,
    );
    expect(dottedResolved.resolvedPath).toBe('src/Acme.Infrastructure');
  });

  it('extracts top-level Kotlin declarations and resolves Kotlin symbols to declaring files', () => {
    const kotlinEntry = [
      'package com.acme.modules.orders',
      'import com.acme.modules.shared.Money',
      '',
      '/* fun commentedOut() {} */',
      'const val DEFAULT_CURRENCY = "USD"',
      'typealias OrderId = String',
      'data class Order(val id: OrderId, var status: String = "fun fakeVal() {}") {',
      '  fun memberIgnored() {}',
      '}',
      'sealed interface OrderEvent',
      'fun interface OrderValidator { fun validate(id: String): Boolean }',
      'object OrderFactory {',
      '  fun create(): Order = Order("1")',
      '}',
      'val Order.isValid: Boolean get() = true',
      'suspend fun <T : Any> List<T>.mapOrders(fn: (T) -> Unit) {',
      '  val localVal = 1',
      '  fun localFun() {}',
      '  forEach(fn)',
      '}',
      'fun placeOrder(id: OrderId): Order {',
      '  return Order(id)',
      '}',
      'val anonObj = object : OrderValidator {',
      '  override fun validate(id: String) = true',
      '}',
    ].join('\n');

    const decl = extractKotlinDeclarations(kotlinEntry);
    expect(decl.packageName).toBe('com.acme.modules.orders');
    expect(decl.symbols.sort()).toEqual([
      'DEFAULT_CURRENCY',
      'Order',
      'OrderEvent',
      'OrderFactory',
      'OrderId',
      'OrderValidator',
      'anonObj',
      'isValid',
      'mapOrders',
      'placeOrder',
    ]);
    expect(decl.symbols).not.toContain('commentedOut');
    expect(decl.symbols).not.toContain('memberIgnored');
    expect(decl.symbols).not.toContain('localVal');
    expect(decl.symbols).not.toContain('localFun');
    expect(decl.symbols).not.toContain('id');
    expect(decl.symbols).not.toContain('status');
    expect(decl.symbols).not.toContain('interface');

    const billingSrc = [
      'package com.acme.modules.billing',
      'import com.acme.modules.orders.placeOrder',
      'import com.acme.modules.orders.OrderFactory.create',
      'import kotlin.collections.List',
    ].join('\n');
    const parsed = extractImports(
      'src/main/kotlin/com/acme/modules/billing/BillingService.kt',
      billingSrc,
    );
    const ctx = {
      knownFiles: new Set([
        'src/main/kotlin/com/acme/modules/billing/BillingService.kt',
        'src/main/kotlin/com/acme/modules/orders/index.kt',
      ]),
      kotlinSymbols: new Map([
        ['com.acme.modules.orders.placeOrder', 'src/main/kotlin/com/acme/modules/orders/index.kt'],
        [
          'com.acme.modules.orders.OrderFactory',
          'src/main/kotlin/com/acme/modules/orders/index.kt',
        ],
      ]),
    };

    const resolvedFn = resolveImport(
      parsed.imports[0]!,
      'src/main/kotlin/com/acme/modules/billing/BillingService.kt',
      ctx,
      parsed.meta,
    );
    expect(resolvedFn.resolvedPath).toBe('src/main/kotlin/com/acme/modules/orders/index.kt');

    const resolvedNested = resolveImport(
      parsed.imports[1]!,
      'src/main/kotlin/com/acme/modules/billing/BillingService.kt',
      ctx,
      parsed.meta,
    );
    expect(resolvedNested.resolvedPath).toBe('src/main/kotlin/com/acme/modules/orders/index.kt');

    const resolvedStdlib = resolveImport(
      parsed.imports[2]!,
      'src/main/kotlin/com/acme/modules/billing/BillingService.kt',
      ctx,
      parsed.meta,
    );
    expect(resolvedStdlib.packageName).toBe('kotlin.collections.List');
  });

  it('resolves multi-module Java imports across separate repository source roots', () => {
    const srcPath = 'modules/billing/src/main/java/com/acme/billing/Service.java';
    const src = [
      'package com.acme.billing;',
      'import com.acme.orders.Order;',
      'import com.acme.orders.Order.Builder;',
      'import com.acme.orders.*;',
    ].join('\n');

    const parsed = extractImports(srcPath, src);
    const knownFiles = new Set([
      srcPath,
      'modules/orders/src/main/java/com/acme/orders/Order.java',
    ]);
    const ctx = { knownFiles };

    expect(resolveImport(parsed.imports[0]!, srcPath, ctx, parsed.meta).resolvedPath).toBe(
      'modules/orders/src/main/java/com/acme/orders/Order.java',
    );
    expect(resolveImport(parsed.imports[1]!, srcPath, ctx, parsed.meta).resolvedPath).toBe(
      'modules/orders/src/main/java/com/acme/orders/Order.java',
    );
    expect(resolveImport(parsed.imports[2]!, srcPath, ctx, parsed.meta).resolvedPath).toBe(
      'modules/orders/src/main/java/com/acme/orders',
    );
  });

  it('excludes member-access and $-prefixed require/import calls while keeping spread require and dynamic import', () => {
    const src = [
      "parser.require('express');",
      "parser?.require('express');",
      "parser.\n  require('express');",
      "obj.import('express');",
      "obj?.import('express');",
      "this.#require('express');",
      "$require('express');",
      "$import('express');",
      "const a = require('express');",
      "const b = { ...require('./spread') };",
      "const c = await import('./dynamic');",
    ].join('\n');

    const { imports } = extractImports('src/domain/order.ts', src);
    expect(imports.map((i) => i.specifier)).toEqual(['express', './spread', './dynamic']);
    expect(imports.map((i) => i.line)).toEqual([10, 11, 12]);
  });

  it('extracts Dart conditional import and export branch URIs with individual line numbers', () => {
    const dartSrc = [
      "import '../shared/repo.dart' if (dart.library.io) '../infrastructure/repo.dart';",
      "export '../shared/stub.dart' // default stub",
      "  if (dart.library.io == 'true') '../infrastructure/io_repo.dart'",
      "  if (dart.library.html) r'../infrastructure/web_repo.dart'",
      '  show OrderRepo;',
      "part 'order_part.dart';",
    ].join('\n');

    const parsed = extractImports('lib/domain/order.dart', dartSrc);
    expect(parsed.imports.map((i) => [i.specifier, i.line])).toEqual([
      ['../shared/repo.dart', 1],
      ['../infrastructure/repo.dart', 1],
      ['../shared/stub.dart', 2],
      ['../infrastructure/io_repo.dart', 3],
      ['../infrastructure/web_repo.dart', 4],
      ['order_part.dart', 6],
    ]);

    const resolved = resolveImports(parsed.imports, 'lib/domain/order.dart', {
      dartPackage: 'sample_app',
      knownFiles: new Set(['lib/shared/repo.dart', 'lib/infrastructure/repo.dart']),
    });
    expect(resolved[1]?.resolvedPath).toBe('lib/infrastructure/repo.dart');
  });

  it('tracks nested block comments in Rust, Dart, and Kotlin while closing C-style comments on first end marker', () => {
    const rustSrc = [
      '/* outer comment',
      ' /* nested comment */',
      ' use sqlx::Pool;',
      '*/',
      'use crate::domain::Order;',
    ].join('\n');
    expect(extractImports('src/domain/order.rs', rustSrc).imports.map((i) => i.specifier)).toEqual([
      'crate::domain::Order',
    ]);

    const dartSrc = [
      '/* outer',
      ' /* inner */',
      " import '../infrastructure/db.dart';",
      '*/',
      "import '../domain/money.dart';",
    ].join('\n');
    expect(
      extractImports('lib/domain/order.dart', dartSrc).imports.map((i) => i.specifier),
    ).toEqual(['../domain/money.dart']);

    const ktSrc = [
      'package com.acme.billing',
      '/* outer',
      ' /* inner */',
      ' import com.acme.orders.secret',
      '*/',
      'import com.acme.shared.Money',
    ].join('\n');
    expect(
      extractImports('src/main/kotlin/com/acme/billing/Bill.kt', ktSrc).imports.map(
        (i) => i.specifier,
      ),
    ).toEqual(['com.acme.shared.Money']);

    const javaSrc = ['package com.acme;', '/* outer /* inner */ import com.acme.Real;', '*/'].join(
      '\n',
    );
    expect(
      extractImports('src/main/java/com/acme/A.java', javaSrc).imports.map((i) => i.specifier),
    ).toEqual(['com.acme.Real']);
  });

  it('extracts and resolves global::-qualified C# using directives', () => {
    const csSrc = [
      'namespace Acme.Domain;',
      'using global::Acme.infrastructure;',
      'global using global::Acme.Infrastructure.Events;',
      'using static global::Acme.Infrastructure.Repo;',
      'using InfraAlias = global::Acme.Infrastructure.Repo;',
    ].join('\n');

    const parsed = extractImports('src/domain/Order.cs', csSrc);
    expect(parsed.imports.map((i) => [i.specifier, i.line])).toEqual([
      ['Acme.infrastructure', 2],
      ['Acme.Infrastructure.Events', 3],
      ['Acme.Infrastructure.Repo', 4],
      ['Acme.Infrastructure.Repo', 5],
    ]);

    const resolved = resolveImports(
      parsed.imports,
      'src/domain/Order.cs',
      {
        knownFiles: new Set(['src/domain/Order.cs', 'src/infrastructure/Repo.cs']),
        csharpNamespaces: new Map([
          ['Acme.infrastructure', 'src/infrastructure'],
          ['Acme.Infrastructure.Repo', 'src/infrastructure'],
        ]),
      },
      parsed.meta,
    );
    expect(resolved[0]?.resolvedPath).toBe('src/infrastructure');
    expect(resolved[2]?.resolvedPath).toBe('src/infrastructure');
  });

  it('normalizes leading :: qualifiers on Rust imports so external crate names resolve consistently', () => {
    const rustSrc = [
      'use ::sqlx::Pool;',
      'use ::serde::{Deserialize, Serialize};',
      'use ::{tokio::spawn};',
    ].join('\n');

    const parsed = extractImports('src/domain/order.rs', rustSrc);
    expect(parsed.imports.map((i) => i.specifier)).toEqual([
      'sqlx::Pool',
      'serde::Deserialize',
      'serde::Serialize',
      'tokio::spawn',
    ]);

    const resolved = resolveImports(parsed.imports, 'src/domain/order.rs', {}, parsed.meta);
    expect(resolved.map((r) => r.packageName)).toEqual(['sqlx', 'serde', 'serde', 'tokio']);

    // Direct resolveImport calls with an un-normalized leading `::` also resolve the crate name.
    const direct = resolveImport(
      {
        specifier: '::sqlx::Pool',
        line: 1,
        snippet: 'use ::sqlx::Pool;',
        language: 'rust',
        kindHint: 'package',
      },
      'src/domain/order.rs',
      {},
      {},
    );
    expect(direct.packageName).toBe('sqlx');
  });

  it('extracts static no-substitution template literals in JS/TS require and import calls while skipping dynamic templates', () => {
    const tsSrc = [
      'const db = require(`pg`);',
      'const mod = await import(`express`);',
      'const infra = await import(`../infrastructure/db`);',
      'const dyn = await import(`./drivers/${name}`);',
      'const dynReq = require(`./${dir}/pg`);',
      'const tagged = require(tag`pg`);',
    ].join('\n');

    const parsed = extractImports('src/domain/order.ts', tsSrc);
    expect(parsed.imports.map((i) => [i.specifier, i.line])).toEqual([
      ['pg', 1],
      ['express', 2],
      ['../infrastructure/db', 3],
    ]);

    const resolved = resolveImports(
      parsed.imports,
      'src/domain/order.ts',
      { knownFiles: new Set(['src/domain/order.ts', 'src/infrastructure/db.ts']) },
      parsed.meta,
    );
    expect(resolved).toEqual([
      expect.objectContaining({ specifier: 'pg', packageName: 'pg' }),
      expect.objectContaining({ specifier: 'express', packageName: 'express' }),
      expect.objectContaining({
        specifier: '../infrastructure/db',
        resolvedPath: 'src/infrastructure/db.ts',
      }),
    ]);
  });

  it('ignores Python imports inside backslash-continued single- and double-quoted strings', () => {
    const pySrc = [
      'EXAMPLE_LF = "line 1 \\',
      'from flask import Flask\\',
      'import requests"',
      "EXAMPLE_CRLF = 'line 1 \\\r",
      "from fastapi import FastAPI'\r",
      'from ..infra.db import Repo',
    ].join('\n');

    const parsed = extractImports('app/domain/service.py', pySrc);
    expect(parsed.imports).toHaveLength(1);
    expect(parsed.imports[0]?.specifier).toBe('..infra.db');
    expect(parsed.imports[0]?.line).toBe(6);
  });

  it('ignores C# multiline verbatim strings with doubled quotes and trailing backslashes', () => {
    const csSrc = [
      'public class Examples {',
      '  public string Ex1 = @"',
      'using Dapper;',
      '""escaped""',
      'namespace Fake.Ns;',
      '";',
      '  public string Ex2 = $@"',
      'using Newtonsoft.Json;',
      '";',
      '  public string Ex3 = @$"',
      'using Npgsql;',
      '";',
      '  public string PathTail = @"C:\\dir\\";',
      '}',
      'namespace Acme.Domain;',
      'using Acme.Real;',
    ].join('\n');

    const parsed = extractImports('src/domain/Order.cs', csSrc);
    expect(parsed.meta.declaredPackage).toBe('Acme.Domain');
    expect(parsed.imports.map((i) => i.specifier)).toEqual(['Acme.Real']);
  });

  it('resolves package-local tsconfig.json aliases without inheriting across sibling/empty project boundaries', () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-pkg-tsconfig-'));
    try {
      mkdirSync(join(ws, 'src/adapters'), { recursive: true });
      mkdirSync(join(ws, 'packages/app/src/domain'), { recursive: true });
      mkdirSync(join(ws, 'packages/app/src/adapters'), { recursive: true });
      mkdirSync(join(ws, 'packages/bare/src'), { recursive: true });
      mkdirSync(join(ws, 'packages/plain/src'), { recursive: true });

      writeFileSync(
        join(ws, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: { '@root/*': ['src/*'] },
          },
        }),
      );
      writeFileSync(join(ws, 'src/adapters/root_repo.ts'), 'export const rootRepo = 1;\n');
      writeFileSync(
        join(ws, 'packages/app/tsconfig.base.json'),
        JSON.stringify({
          compilerOptions: {
            baseUrl: 'src',
            paths: { '@app/*': ['*'] },
          },
        }),
      );
      writeFileSync(
        join(ws, 'packages/app/tsconfig.json'),
        JSON.stringify({ extends: './tsconfig.base.json' }),
      );
      writeFileSync(
        join(ws, 'packages/app/src/adapters/app_repo.ts'),
        'export const appRepo = 1;\n',
      );
      writeFileSync(
        join(ws, 'packages/bare/tsconfig.json'),
        JSON.stringify({ compilerOptions: {} }),
      );

      const ctx = loadWorkspaceResolveContext(ws);
      const appPath = 'packages/app/src/domain/order.ts';
      const appSrc = "import { appRepo } from '@app/adapters/app_repo';\n";
      const [appResolved] = resolveImports(extractImports(appPath, appSrc).imports, appPath, ctx);
      expect(appResolved?.resolvedPath).toBe('packages/app/src/adapters/app_repo.ts');

      // An empty package-local tsconfig stops upward inheritance from root tsconfig.
      const barePath = 'packages/bare/src/index.ts';
      const bareSrc = "import { rootRepo } from '@root/adapters/root_repo';\n";
      const [bareResolved] = resolveImports(
        extractImports(barePath, bareSrc).imports,
        barePath,
        ctx,
      );
      expect(bareResolved?.resolvedPath).toBeUndefined();
      expect(bareResolved?.packageName).toBe('@root/adapters');

      // A package without its own tsconfig falls back to the root tsconfig.
      const plainPath = 'packages/plain/src/index.ts';
      const [plainResolved] = resolveImports(
        extractImports(plainPath, bareSrc).imports,
        plainPath,
        ctx,
      );
      expect(plainResolved?.resolvedPath).toBe('src/adapters/root_repo.ts');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('resolves nested Go modules and Dart pubspec packages per source file without inheriting across empty boundaries', () => {
    expect(parseGoModModule('module "example.com/quoted"\ngo 1.22\n')).toBe('example.com/quoted');

    const ws = mkdtempSync(join(tmpdir(), 'vor-nested-go-dart-'));
    try {
      mkdirSync(join(ws, 'services/orders/domain'), { recursive: true });
      mkdirSync(join(ws, 'services/orders/infrastructure'), { recursive: true });
      mkdirSync(join(ws, 'services/bare/domain'), { recursive: true });
      mkdirSync(join(ws, 'services/plain/domain'), { recursive: true });
      mkdirSync(join(ws, 'packages/billing/lib/domain'), { recursive: true });
      mkdirSync(join(ws, 'packages/bare_dart/lib/domain'), { recursive: true });

      writeFileSync(join(ws, 'go.mod'), 'module example.com/root\ngo 1.22\n');
      writeFileSync(join(ws, 'services/orders/go.mod'), 'module "example.com/orders"\ngo 1.22\n');
      writeFileSync(join(ws, 'services/bare/go.mod'), '// empty go.mod boundary\n');
      writeFileSync(join(ws, 'pubspec.yaml'), 'name: root_pkg\n');
      writeFileSync(join(ws, 'packages/billing/pubspec.yaml'), 'name: billing_pkg\n');
      writeFileSync(join(ws, 'packages/bare_dart/pubspec.yaml'), '# empty pubspec boundary\n');

      const ctx = loadWorkspaceResolveContext(ws);

      const goOrderPath = 'services/orders/domain/order.go';
      const [goOrderImp] = resolveImports(
        extractImports(goOrderPath, 'package domain\nimport "example.com/orders/infrastructure"\n')
          .imports,
        goOrderPath,
        ctx,
      );
      expect(goOrderImp?.resolvedPath).toBe('services/orders/infrastructure');

      // Empty services/bare/go.mod blocks inheritance from root go.mod.
      const goBarePath = 'services/bare/domain/order.go';
      const [goBareImp] = resolveImports(
        extractImports(goBarePath, 'package domain\nimport "example.com/root/infra"\n').imports,
        goBarePath,
        ctx,
      );
      expect(goBareImp?.resolvedPath).toBeUndefined();
      expect(goBareImp?.packageName).toBe('example.com/root/infra');

      // Subdirectory without go.mod falls back to root go.mod.
      const goPlainPath = 'services/plain/domain/order.go';
      const [goPlainImp] = resolveImports(
        extractImports(goPlainPath, 'package domain\nimport "example.com/root/infra"\n').imports,
        goPlainPath,
        ctx,
      );
      expect(goPlainImp?.resolvedPath).toBe('infra');

      const dartOrderPath = 'packages/billing/lib/domain/invoice.dart';
      const [dartOrderImp] = resolveImports(
        extractImports(dartOrderPath, "import 'package:billing_pkg/infra/db.dart';\n").imports,
        dartOrderPath,
        ctx,
      );
      expect(dartOrderImp?.resolvedPath).toBe('packages/billing/lib/infra/db.dart');

      const dartBarePath = 'packages/bare_dart/lib/domain/invoice.dart';
      const [dartBareImp] = resolveImports(
        extractImports(dartBarePath, "import 'package:root_pkg/infra/db.dart';\n").imports,
        dartBarePath,
        ctx,
      );
      expect(dartBareImp?.resolvedPath).toBeUndefined();
      expect(dartBareImp?.packageName).toBe('root_pkg');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('extracts continued Python imports across LF/CRLF lines and semicolons with accurate physical line numbers', () => {
    const pyLf = ['import os, \\', '    flask', 's = "; import fake"'].join('\n');
    const parsedLf = extractImports('app/domain/service.py', pyLf);
    expect(parsedLf.imports.map((i) => ({ specifier: i.specifier, line: i.line }))).toEqual([
      { specifier: 'os', line: 1 },
      { specifier: 'flask', line: 2 },
    ]);

    const pyCrlf = 'import os, \\\r\nflask\r\n';
    const parsedCrlf = extractImports('app/domain/service.py', pyCrlf);
    expect(parsedCrlf.imports.map((i) => ({ specifier: i.specifier, line: 2 }))).toBeTruthy();
    expect(parsedCrlf.imports.map((i) => ({ specifier: i.specifier, line: i.line }))).toEqual([
      { specifier: 'os', line: 1 },
      { specifier: 'flask', line: 2 },
    ]);

    const pyLeadingCont = ['import \\', '    os as o, \\', '    sqlalchemy.orm as sa'].join('\n');
    const parsedLeading = extractImports('app/domain/service.py', pyLeadingCont);
    expect(parsedLeading.imports.map((i) => ({ specifier: i.specifier, line: i.line }))).toEqual([
      { specifier: 'os', line: 2 },
      { specifier: 'sqlalchemy.orm', line: 3 },
    ]);

    const pyFromCont = ['from app.infra \\', '    import repo, \\', '    client'].join('\n');
    const parsedFrom = extractImports('app/domain/service.py', pyFromCont);
    expect(parsedFrom.imports).toHaveLength(1);
    expect(parsedFrom.imports[0]?.specifier).toBe('app.infra');
    expect(parsedFrom.imports[0]?.line).toBe(1);
    expect(parsedFrom.imports[0]?.importedNames).toEqual([
      { name: 'repo', line: 2 },
      { name: 'client', line: 3 },
    ]);

    const pySemi = 'from app.domain import foo; import flask\n';
    const parsedSemi = extractImports('app/domain/service.py', pySemi);
    expect(parsedSemi.imports.map((i) => i.specifier)).toEqual(['app.domain', 'flask']);
  });

  it('tracks enclosing inline Rust mod scopes when resolving self/super and nested mod declarations', () => {
    const knownFiles = new Set([
      'src/domain/order.rs',
      'src/domain/infrastructure.rs',
      'src/domain/order/child/sub.rs',
      'src/domain/order/child/helper.rs',
      'src/infrastructure/mod.rs',
    ]);
    const ctx = { knownFiles };
    const rsSrc = [
      'mod child {',
      "  const BRACE: char = '{';",
      '  mod sub;',
      '  use super::Order;',
      '  use self::helper::Foo;',
      '  use super::super::infrastructure::Repo;',
      '  mod inner {',
      '    use super::super::super::super::infrastructure::Repo;',
      '  }',
      '}',
    ].join('\n');

    const extracted = extractImports('src/domain/order.rs', rsSrc);
    const resolved = resolveImports(extracted.imports, 'src/domain/order.rs', ctx);
    expect(resolved.map((r) => ({ spec: r.specifier, path: r.resolvedPath }))).toEqual([
      { spec: 'super::Order', path: 'src/domain/order.rs' },
      { spec: 'self::helper::Foo', path: 'src/domain/order/child/helper.rs' },
      { spec: 'super::super::infrastructure::Repo', path: 'src/domain/infrastructure.rs' },
      {
        spec: 'super::super::super::super::infrastructure::Repo',
        path: 'src/infrastructure/mod.rs',
      },
      { spec: 'mod:sub', path: 'src/domain/order/child/sub.rs' },
    ]);
  });

  it('does not let unfinished import/use patterns in string or regex literals swallow subsequent real imports', () => {
    const tsSrc = [
      'const example = "import {";',
      'const tpl = `export type {`;',
      'const re = /import {/;',
      'import { foo } from "../infrastructure/foo";',
      'import "./side_effect";',
      'const db = require("../infrastructure/db");',
      'const dyn = import("../infrastructure/dyn");',
    ].join('\n');
    const tsParsed = extractImports('src/domain/order.ts', tsSrc);
    expect(tsParsed.imports.map((i) => ({ spec: i.specifier, line: i.line }))).toEqual([
      { spec: '../infrastructure/foo', line: 4 },
      { spec: './side_effect', line: 5 },
      { spec: '../infrastructure/db', line: 6 },
      { spec: '../infrastructure/dyn', line: 7 },
    ]);

    const goSrc = [
      'package domain',
      'const ex = "import ("',
      'import (',
      '  "example.com/app/infrastructure"',
      ')',
    ].join('\n');
    const goParsed = extractImports('domain/order.go', goSrc);
    expect(goParsed.imports.map((i) => i.specifier)).toEqual(['example.com/app/infrastructure']);

    const rsSrc = ['macro_rules! m { () => { "use " } }', 'use crate::infrastructure::Repo;'].join(
      '\n',
    );
    const rsParsed = extractImports('src/domain/order.rs', rsSrc);
    expect(rsParsed.imports.map((i) => i.specifier)).toEqual(['crate::infrastructure::Repo']);
  });

  it('extracts Python imports inside single-line compound suites while ignoring strings', () => {
    const pySrc = [
      'if enabled: import flask',
      'if True:import sqlalchemy',
      'if TYPE_CHECKING: from ..infra import repo',
      'try: import os, \\',
      '    requests',
      'def f(): import httpx',
      's = "if True: import fake"; if True: import django',
    ].join('\n');
    const parsed = extractImports('app/domain/service.py', pySrc);
    expect(parsed.imports.map((i) => ({ spec: i.specifier, line: i.line }))).toEqual([
      { spec: '..infra', line: 3 },
      { spec: 'flask', line: 1 },
      { spec: 'sqlalchemy', line: 2 },
      { spec: 'os', line: 4 },
      { spec: 'requests', line: 5 },
      { spec: 'httpx', line: 6 },
      { spec: 'django', line: 7 },
    ]);
  });

  it('honors explicit #[path = "..."] attributes on Rust external and inline mod declarations', () => {
    const knownFiles = new Set([
      'src/domain/order.rs',
      'src/infrastructure/repo.rs',
      'src/infrastructure/alt.rs',
      'src/domain/order/child/custom.rs',
    ]);
    const ctx = { knownFiles };
    const rsSrc = [
      '#[path = "../infrastructure/repo.rs"]',
      'mod repo;',
      '#[path = "../infrastructure/alt.rs"]',
      '#[cfg(test)]',
      'pub(crate) mod alt;',
      '#[path = r#"../infrastructure/repo.rs"#]',
      'mod raw_repo;',
      '#[path = "../infrastructure"]',
      'mod inner {',
      '  mod repo;',
      '}',
      'mod child {',
      '  #[path = "custom.rs"]',
      '  mod custom_mod;',
      '}',
    ].join('\n');

    const extracted = extractImports('src/domain/order.rs', rsSrc);
    const resolved = resolveImports(extracted.imports, 'src/domain/order.rs', ctx);
    expect(resolved.map((r) => ({ spec: r.specifier, path: r.resolvedPath }))).toEqual([
      { spec: 'mod:repo', path: 'src/infrastructure/repo.rs' },
      { spec: 'mod:alt', path: 'src/infrastructure/alt.rs' },
      { spec: 'mod:raw_repo', path: 'src/infrastructure/repo.rs' },
      { spec: 'mod:repo', path: 'src/infrastructure/repo.rs' },
      { spec: 'mod:custom_mod', path: 'src/domain/order/child/custom.rs' },
    ]);
  });

  it('resolves Rust crate::, super::, and mod imports against the governing Cargo crate target', () => {
    const knownFiles = new Set([
      'src/lib.rs',
      'src/infrastructure/repo.rs',
      'src/domain/order.rs',
      'src/domain/main.rs',
      'src/bin/worker/main.rs',
      'src/bin/worker/domain/mod.rs',
      'src/bin/worker/infrastructure/mod.rs',
      'crates/billing/src/lib.rs',
      'crates/billing/src/bin/worker/main.rs',
      'crates/billing/src/bin/worker/domain/mod.rs',
      'crates/billing/src/bin/worker/infrastructure/mod.rs',
      'examples/demo/main.rs',
      'examples/demo/domain/mod.rs',
      'examples/demo/infrastructure/mod.rs',
    ]);
    const ctx = { knownFiles };

    const workerDomain = [
      'use crate::infrastructure::Repo;',
      'use crate::Config;',
      'use super::AppConfig;',
    ].join('\n');
    const resolvedWorker = resolveImports(
      extractImports('src/bin/worker/domain/mod.rs', workerDomain).imports,
      'src/bin/worker/domain/mod.rs',
      ctx,
    );
    expect(resolvedWorker.map((r) => r.resolvedPath)).toEqual([
      'src/bin/worker/infrastructure/mod.rs',
      'src/bin/worker/main.rs',
      'src/bin/worker/main.rs',
    ]);

    const resolvedWorkspaceWorker = resolveImports(
      extractImports(
        'crates/billing/src/bin/worker/domain/mod.rs',
        'use crate::infrastructure::Repo;',
      ).imports,
      'crates/billing/src/bin/worker/domain/mod.rs',
      ctx,
    );
    expect(resolvedWorkspaceWorker.map((r) => r.resolvedPath)).toEqual([
      'crates/billing/src/bin/worker/infrastructure/mod.rs',
    ]);

    const resolvedExample = resolveImports(
      extractImports('examples/demo/domain/mod.rs', 'use crate::infrastructure::Repo;').imports,
      'examples/demo/domain/mod.rs',
      ctx,
    );
    expect(resolvedExample.map((r) => r.resolvedPath)).toEqual([
      'examples/demo/infrastructure/mod.rs',
    ]);

    const ordinarySub = resolveImports(
      extractImports('src/domain/order.rs', 'use crate::infrastructure::repo::Repo;').imports,
      'src/domain/order.rs',
      ctx,
    );
    expect(ordinarySub.map((r) => r.resolvedPath)).toEqual(['src/infrastructure/repo.rs']);

    const cliKnown = new Set(['src/lib.rs', 'src/bin/cli.rs', 'src/bin/helper/mod.rs']);
    const cliSrc = ['mod helper;', 'use crate::helper::Run;', 'use crate::Local;'].join('\n');
    const resolvedCli = resolveImports(
      extractImports('src/bin/cli.rs', cliSrc).imports,
      'src/bin/cli.rs',
      { knownFiles: cliKnown },
    );
    expect(resolvedCli.map((r) => ({ spec: r.specifier, path: r.resolvedPath }))).toEqual([
      { spec: 'crate::helper::Run', path: 'src/bin/helper/mod.rs' },
      { spec: 'crate::Local', path: 'src/bin/cli.rs' },
      { spec: 'mod:helper', path: 'src/bin/helper/mod.rs' },
    ]);

    const explicitManifest = parseCargoManifest(
      [
        '[package]',
        'name = "app"',
        'description = """',
        '[lib]',
        'path = "src/ignored.rs"',
        '"""',
        'autobins = false # only explicit bins',
        '',
        '[[bin]]',
        'name = "job"',
        'path = "src/workers/job/entry.rs"',
      ].join('\n'),
    );
    const customCtx = {
      knownFiles: new Set([
        'src/lib.rs',
        'src/workers/job/entry.rs',
        'src/workers/job/domain/mod.rs',
        'src/workers/job/infrastructure/mod.rs',
        'src/bin/worker/main.rs',
        'src/bin/worker/domain/mod.rs',
      ]),
      cargoManifestsByDir: new Map([['', explicitManifest]]),
    };
    expect(
      resolveImports(
        extractImports('src/workers/job/domain/mod.rs', 'use crate::infrastructure::Repo;').imports,
        'src/workers/job/domain/mod.rs',
        customCtx,
      ).map((r) => r.resolvedPath),
    ).toEqual(['src/workers/job/infrastructure/mod.rs']);
    expect(
      resolveImports(
        extractImports('src/workers/job/entry.rs', 'mod domain;').imports,
        'src/workers/job/entry.rs',
        customCtx,
      ).map((r) => r.resolvedPath),
    ).toEqual(['src/workers/job/domain/mod.rs']);
    // With autobins = false, src/bin/worker falls back to src/lib.rs instead of a bin crate target.
    expect(
      resolveImports(
        extractImports('src/bin/worker/domain/mod.rs', 'use crate::infrastructure::Repo;').imports,
        'src/bin/worker/domain/mod.rs',
        customCtx,
      ).map((r) => r.resolvedPath),
    ).toEqual(['src/lib.rs']);

    const workspaceRootOnly = parseCargoManifest('[workspace]\nmembers = ["crates/billing"]\n');
    expect(workspaceRootOnly.isPackage).toBe(false);
    expect(
      resolveImports(
        extractImports(
          'crates/billing/src/bin/worker/domain/mod.rs',
          'use crate::infrastructure::Repo;',
        ).imports,
        'crates/billing/src/bin/worker/domain/mod.rs',
        {
          knownFiles,
          cargoManifestsByDir: new Map([['', workspaceRootOnly]]),
        },
      ).map((r) => r.resolvedPath),
    ).toEqual(['crates/billing/src/bin/worker/infrastructure/mod.rs']);
  });

  it('normalizes whitespace and comments around Rust :: path separators while keeping line numbers', () => {
    const knownFiles = new Set([
      'src/lib.rs',
      'src/domain/order.rs',
      'src/infrastructure/mod.rs',
      'src/infrastructure/sub.rs',
    ]);
    const rsSrc = [
      'use crate::',
      '    infrastructure::Repo;',
      'use crate :: /* inner */ infrastructure :: Repo as AliasedRepo;',
      'use crate::',
      '    infrastructure :: *;',
      'use crate ::',
      '    infrastructure :: {',
      '        self as infra,',
      '        sub ::',
      '            Helper as H,',
      '    };',
      'use ::',
      '    serde :: Serialize;',
    ].join('\n');

    const extracted = extractImports('src/domain/order.rs', rsSrc);
    const resolved = resolveImports(extracted.imports, 'src/domain/order.rs', { knownFiles });

    expect(
      resolved.map((r) => ({
        spec: r.specifier,
        line: r.line,
        resolvedPath: r.resolvedPath,
        packageName: r.packageName,
      })),
    ).toEqual([
      {
        spec: 'crate::infrastructure::Repo',
        line: 1,
        resolvedPath: 'src/infrastructure/mod.rs',
        packageName: undefined,
      },
      {
        spec: 'crate::infrastructure::Repo',
        line: 3,
        resolvedPath: 'src/infrastructure/mod.rs',
        packageName: undefined,
      },
      {
        spec: 'crate::infrastructure',
        line: 4,
        resolvedPath: 'src/infrastructure/mod.rs',
        packageName: undefined,
      },
      {
        spec: 'crate::infrastructure',
        line: 8,
        resolvedPath: 'src/infrastructure/mod.rs',
        packageName: undefined,
      },
      {
        spec: 'crate::infrastructure::sub::Helper',
        line: 9,
        resolvedPath: 'src/infrastructure/sub.rs',
        packageName: undefined,
      },
      {
        spec: 'serde::Serialize',
        line: 12,
        resolvedPath: undefined,
        packageName: 'serde',
      },
    ]);
  });

  it('resolves imports of the package own Rust library target via [package].name and [lib].name overrides', () => {
    const hyphenManifest = parseCargoManifest(
      '[package]\nname = "arch-sample"\nversion = "0.1.0"\n',
    );
    const knownLibRepo = new Set([
      'src/lib.rs',
      'src/infrastructure/mod.rs',
      'src/bin/worker/main.rs',
      'src/bin/worker/domain/mod.rs',
    ]);
    const hyphenCtx = {
      knownFiles: knownLibRepo,
      cargoManifestsByDir: new Map([['', hyphenManifest]]),
    };
    const hyphenResolved = resolveImports(
      extractImports(
        'src/bin/worker/domain/mod.rs',
        [
          'use arch_sample::infrastructure::Repo;',
          'use arch_sample;',
          'use serde::Serialize;',
        ].join('\n'),
      ).imports,
      'src/bin/worker/domain/mod.rs',
      hyphenCtx,
    );
    expect(
      hyphenResolved.map((r) => ({
        spec: r.specifier,
        resolvedPath: r.resolvedPath,
        packageName: r.packageName,
      })),
    ).toEqual([
      {
        spec: 'arch_sample::infrastructure::Repo',
        resolvedPath: 'src/infrastructure/mod.rs',
        packageName: undefined,
      },
      { spec: 'arch_sample', resolvedPath: 'src/lib.rs', packageName: undefined },
      { spec: 'serde::Serialize', resolvedPath: undefined, packageName: 'serde' },
    ]);

    const overrideManifest = parseCargoManifest(
      [
        '[package]',
        'name = "arch-sample"',
        'version = "0.1.0"',
        '',
        '[lib]',
        'name = "core-lib"',
        'path = "lib/root.rs"',
      ].join('\n'),
    );
    const overrideCtx = {
      knownFiles: new Set([
        'lib/root.rs',
        'lib/infrastructure/mod.rs',
        'src/bin/worker/main.rs',
        'src/bin/worker/domain/mod.rs',
      ]),
      cargoManifestsByDir: new Map([['', overrideManifest]]),
    };
    const overrideResolved = resolveImports(
      extractImports(
        'src/bin/worker/domain/mod.rs',
        [
          'use core_lib::infrastructure::Repo;',
          'use core_lib::RootItem;',
          'use arch_sample::External;',
        ].join('\n'),
      ).imports,
      'src/bin/worker/domain/mod.rs',
      overrideCtx,
    );
    expect(
      overrideResolved.map((r) => ({
        spec: r.specifier,
        resolvedPath: r.resolvedPath,
        packageName: r.packageName,
      })),
    ).toEqual([
      {
        spec: 'core_lib::infrastructure::Repo',
        resolvedPath: 'lib/infrastructure/mod.rs',
        packageName: undefined,
      },
      { spec: 'core_lib::RootItem', resolvedPath: 'lib/root.rs', packageName: undefined },
      { spec: 'arch_sample::External', resolvedPath: undefined, packageName: 'arch_sample' },
    ]);

    const workspaceRootOnly = parseCargoManifest('[workspace]\nmembers = ["crates/billing"]\n');
    const nestedBillingManifest = parseCargoManifest(
      '[package]\nname = "billing-core"\nversion = "0.1.0"\n',
      'crates/billing',
    );
    const nestedCtx = {
      knownFiles: new Set([
        'crates/billing/src/lib.rs',
        'crates/billing/src/infrastructure/mod.rs',
        'crates/billing/src/bin/worker/main.rs',
        'crates/billing/src/bin/worker/domain/mod.rs',
      ]),
      cargoManifestsByDir: new Map<string, ReturnType<typeof parseCargoManifest> | null>([
        ['', workspaceRootOnly],
        ['crates/billing', nestedBillingManifest],
      ]),
    };
    expect(
      resolveImports(
        extractImports(
          'crates/billing/src/bin/worker/domain/mod.rs',
          'use billing_core::infrastructure::Repo;',
        ).imports,
        'crates/billing/src/bin/worker/domain/mod.rs',
        nestedCtx,
      ).map((r) => r.resolvedPath),
    ).toEqual(['crates/billing/src/infrastructure/mod.rs']);

    const binOnlyManifest = parseCargoManifest('[package]\nname = "sqlx"\nversion = "0.1.0"\n');
    const binOnlyRes = resolveImports(
      extractImports('src/bin/worker/domain/mod.rs', 'use sqlx::PgPool;').imports,
      'src/bin/worker/domain/mod.rs',
      {
        knownFiles: new Set(['src/bin/worker/main.rs', 'src/bin/worker/domain/mod.rs']),
        cargoManifestsByDir: new Map([['', binOnlyManifest]]),
      },
    );
    expect(binOnlyRes[0]?.resolvedPath).toBeUndefined();
    expect(binOnlyRes[0]?.packageName).toBe('sqlx');

    const autoLibDisabled = parseCargoManifest(
      '[package]\nname = "arch-sample"\nautolib = false\n',
    );
    const autoLibOffRes = resolveImports(
      extractImports('src/bin/worker/domain/mod.rs', 'use arch_sample::infrastructure::Repo;')
        .imports,
      'src/bin/worker/domain/mod.rs',
      {
        knownFiles: knownLibRepo,
        cargoManifestsByDir: new Map([['', autoLibDisabled]]),
      },
    );
    expect(autoLibOffRes[0]?.resolvedPath).toBeUndefined();
    expect(autoLibOffRes[0]?.packageName).toBe('arch_sample');
  });

  it('parses go.work use/replace directives and go.mod local replacements safely', () => {
    const work = parseGoWork(
      [
        'go 1.22',
        '',
        'use ./app // trailing comment',
        'use (',
        '  "./storage"',
        '  `../shared`',
        '  ../../outside // escapes repo root — ignored',
        '  ./app // duplicate ignored',
        ')',
        '',
        'replace example.com/legacy => ./legacy',
        'replace (',
        '  example.com/override v1.2.3 => ../override-mod',
        '  example.com/remote v1.0.0 => github.com/fork/remote v1.1.0',
        ')',
      ].join('\n'),
      'services',
    );
    expect(work.useDirs).toEqual(['services/app', 'services/storage', 'shared']);
    expect(work.replaces).toEqual([
      { modulePath: 'example.com/legacy', dir: 'services/legacy' },
      { modulePath: 'example.com/override', dir: 'override-mod' },
    ]);

    const modReplaces = parseGoModReplaces(
      [
        'module example.com/app',
        'require (',
        '  example.com/storage v0.0.0',
        ')',
        'replace example.com/storage => ../storage',
        'replace (',
        '  example.com/local v0.1.0 => ./local',
        '  example.com/remote => github.com/fork/remote v1.0.0',
        '  example.com/outside => ../../outside',
        ')',
      ].join('\n'),
      'app',
    );
    expect(modReplaces).toEqual([
      { modulePath: 'example.com/storage', dir: 'storage' },
      { modulePath: 'example.com/local', dir: 'app/local' },
    ]);
  });

  it('resolves Go workspace sibling modules and local replace targets before external fallback', () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-go-work-'));
    try {
      mkdirSync(join(ws, 'app/domain'), { recursive: true });
      mkdirSync(join(ws, 'storage/infrastructure'), { recursive: true });
      mkdirSync(join(ws, 'override-storage/infrastructure'), { recursive: true });
      mkdirSync(join(ws, 'legacy-consumer/domain'), { recursive: true });
      mkdirSync(join(ws, 'isolated/domain'), { recursive: true });

      writeFileSync(
        join(ws, 'go.work'),
        ['go 1.22', 'use (', '  ./app', '  ./storage', ')', ''].join('\n'),
      );
      writeFileSync(join(ws, 'app/go.mod'), 'module example.com/app\ngo 1.22\n');
      writeFileSync(join(ws, 'storage/go.mod'), 'module example.com/storage\ngo 1.22\n');
      writeFileSync(
        join(ws, 'override-storage/go.mod'),
        'module example.com/storage/submod\ngo 1.22\n',
      );
      writeFileSync(
        join(ws, 'legacy-consumer/go.mod'),
        ['module example.com/legacy', 'replace example.com/storage => ../storage'].join('\n'),
      );
      // Empty go.mod without go.work or replace must still block unrelated imports.
      writeFileSync(join(ws, 'isolated/go.mod'), '// empty go.mod\n');

      const ctx = loadWorkspaceResolveContext(ws);

      // 1. Sibling module via root go.work.
      const resolvedSibling = resolveImports(
        extractImports(
          'app/domain/order.go',
          [
            'package domain',
            'import (',
            '  "example.com/storage/infrastructure"',
            '  "example.com/storage"',
            '  "github.com/gin-gonic/gin"',
            ')',
          ].join('\n'),
        ).imports,
        'app/domain/order.go',
        ctx,
      );
      expect(
        resolvedSibling.map((r) => ({ resolvedPath: r.resolvedPath, packageName: r.packageName })),
      ).toEqual([
        { resolvedPath: 'storage/infrastructure', packageName: undefined },
        { resolvedPath: 'storage', packageName: undefined },
        { resolvedPath: undefined, packageName: 'github.com/gin-gonic/gin' },
      ]);

      // 2. go.mod local replace resolves without needing go.work, while empty isolated/go.mod still blocks unrelated imports.
      const noWorkCtx = loadWorkspaceResolveContext(ws);
      noWorkCtx.goWorksByDir = new Map([['', null]]);
      const [replacedImport] = resolveImports(
        extractImports(
          'legacy-consumer/domain/order.go',
          'package domain\nimport "example.com/storage/infrastructure"\n',
        ).imports,
        'legacy-consumer/domain/order.go',
        noWorkCtx,
      );
      expect(replacedImport?.resolvedPath).toBe('storage/infrastructure');

      const [isolatedImp] = resolveImports(
        extractImports(
          'isolated/domain/order.go',
          'package domain\nimport "example.com/app/infrastructure"\n',
        ).imports,
        'isolated/domain/order.go',
        noWorkCtx,
      );
      expect(isolatedImp?.resolvedPath).toBeUndefined();
      expect(isolatedImp?.packageName).toBe('example.com/app/infrastructure');

      // 3. go.work replace takes priority over use ./storage, and longest module prefix wins.
      const overrideCtx = {
        goWorksByDir: new Map([
          [
            '',
            parseGoWork(
              [
                'use (',
                '  .',
                '  ./app',
                '  ./storage',
                '  ./override-storage',
                ')',
                'replace example.com/storage => ./override-storage',
              ].join('\n'),
            ),
          ],
        ]),
        goModulesByDir: new Map([
          ['', 'example.com/root'],
          ['app', 'example.com/app'],
          ['storage', 'example.com/storage'],
          ['override-storage', 'example.com/root/submod'],
        ]),
      };
      const [replacedWork] = resolveImports(
        extractImports(
          'app/domain/order.go',
          'package domain\nimport "example.com/storage/infrastructure"\n',
        ).imports,
        'app/domain/order.go',
        overrideCtx,
      );
      expect(replacedWork?.resolvedPath).toBe('override-storage/infrastructure');

      const [longestPrefix] = resolveImports(
        extractImports(
          'app/domain/order.go',
          'package domain\nimport "example.com/root/submod/infrastructure"\n',
        ).imports,
        'app/domain/order.go',
        overrideCtx,
      );
      expect(longestPrefix?.resolvedPath).toBe('override-storage/infrastructure');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('monorepo workspace resolution & extractor hardening (#150)', () => {
  it('resolves npm/pnpm workspace packages, exports, dist->src fallback, and Node #imports', () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-ws-node-'));
    try {
      mkdirSync(join(ws, 'packages/domain/src'), { recursive: true });
      mkdirSync(join(ws, 'packages/infra/src'), { recursive: true });
      mkdirSync(join(ws, 'packages/utils/src'), { recursive: true });
      writeFileSync(
        join(ws, 'package.json'),
        JSON.stringify({
          name: 'monorepo',
          private: true,
          workspaces: ['packages/*'],
          imports: { '#root-only': './root-secret.ts' },
        }),
      );
      writeFileSync(
        join(ws, 'pnpm-workspace.yaml'),
        'packages:\n  - "packages/*"\n  - "!packages/ignored"\n',
      );
      writeFileSync(
        join(ws, 'packages/infra/package.json'),
        JSON.stringify({
          name: '@acme/infra',
          main: './dist/index.js',
          exports: {
            '.': { import: './dist/index.js' },
            './db/*': './dist/db/*.js',
          },
        }),
      );
      writeFileSync(join(ws, 'packages/infra/src/index.ts'), 'export const db = 1;\n');
      mkdirSync(join(ws, 'packages/infra/src/db'), { recursive: true });
      writeFileSync(join(ws, 'packages/infra/src/db/pg.ts'), 'export const pg = 1;\n');
      writeFileSync(
        join(ws, 'packages/domain/package.json'),
        JSON.stringify({
          name: '@acme/domain',
          imports: {
            '#internal/*': './src/internal/*.ts',
            '#db': 'pg',
          },
        }),
      );
      mkdirSync(join(ws, 'packages/domain/src/internal'), { recursive: true });
      writeFileSync(
        join(ws, 'packages/domain/src/internal/clock.ts'),
        'export const now = () => 1;\n',
      );
      writeFileSync(join(ws, 'packages/domain/src/order.ts'), '');

      const ctx = loadWorkspaceResolveContext(ws);
      const source = 'packages/domain/src/order.ts';
      const { imports } = extractImports(
        source,
        [
          "import { db } from '@acme/infra';",
          "import { pg } from '@acme/infra/db/pg';",
          "import { now } from '#internal/clock';",
          "import express from 'express';",
          "import client from '#db';",
          "import secret from '#root-only';",
        ].join('\n'),
      );
      const resolved = resolveImports(imports, source, ctx);
      expect(resolved[0]?.resolvedPath).toBe('packages/infra/src/index.ts');
      expect(resolved[1]?.resolvedPath).toBe('packages/infra/src/db/pg.ts');
      expect(resolved[2]?.resolvedPath).toBe('packages/domain/src/internal/clock.ts');
      expect(resolved[3]?.packageName).toBe('express');
      // `#db -> 'pg'` maps to external packageName 'pg' instead of bogus repo path 'packages/domain/pg'.
      expect(resolved[4]?.resolvedPath).toBeUndefined();
      expect(resolved[4]?.packageName).toBe('pg');
      // Nested package.json boundary prevents inheriting `#root-only` from root package.json.
      expect(resolved[5]?.resolvedPath).toBeUndefined();
      expect(resolved[5]?.packageName).toBe('#root-only');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('supports jsconfig.json, solution-style references, ${configDir}, depth-5 + dir extends, and paths fallback', () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-ws-tsconfig-'));
    try {
      mkdirSync(join(ws, 'config/d1/d2/d3/d4'), { recursive: true });
      mkdirSync(join(ws, 'apps/web/src/components'), { recursive: true });
      mkdirSync(join(ws, 'shared/fallback/legacy'), { recursive: true });
      mkdirSync(join(ws, 'js-app/src'), { recursive: true });

      // Solution-style root tsconfig referencing ./apps/web/tsconfig.app.json + base chain of depth 5
      writeFileSync(
        join(ws, 'config/d1/d2/d3/d4/base.json'),
        JSON.stringify({ compilerOptions: { paths: { '@cfg/*': ['${configDir}/src/*'] } } }),
      );
      writeFileSync(
        join(ws, 'config/d1/d2/d3/tsconfig.json'),
        JSON.stringify({ extends: './d4/base.json' }),
      );
      writeFileSync(join(ws, 'config/d1/d2/tsconfig.json'), JSON.stringify({ extends: './d3' }));
      writeFileSync(join(ws, 'config/d1/tsconfig.json'), JSON.stringify({ extends: './d2' }));
      writeFileSync(
        join(ws, 'apps/web/tsconfig.app.json'),
        JSON.stringify({
          extends: '../../config/d1',
          compilerOptions: {
            paths: {
              '@/*': ['./src/*'],
              '*': ['../../shared/fallback/*'],
            },
          },
        }),
      );
      writeFileSync(
        join(ws, 'tsconfig.json'),
        JSON.stringify({
          files: [],
          references: [{ path: './apps/web/tsconfig.app.json' }],
        }),
      );
      writeFileSync(join(ws, 'apps/web/src/components/Btn.ts'), 'export const Btn = 1;\n');
      writeFileSync(join(ws, 'shared/fallback/legacy/util.ts'), 'export const util = 1;\n');
      writeFileSync(
        join(ws, 'js-app/jsconfig.json'),
        JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
      );
      writeFileSync(join(ws, 'js-app/src/helper.js'), 'export const h = 1;\n');

      const ctx = loadWorkspaceResolveContext(ws);
      const { imports } = extractImports(
        'apps/web/src/main.ts',
        [
          "import { Btn } from '@/components/Btn';",
          "import { Btn as CfgBtn } from '@cfg/components/Btn';",
          "import { util } from 'legacy/util';",
        ].join('\n'),
      );
      const parsedDepth5 = parseTsConfigContent(
        JSON.stringify({ extends: '../../config/d1' }),
        (rel) => {
          try {
            return readFileSync(join(ws, rel), 'utf-8');
          } catch {
            return null;
          }
        },
        0,
        'apps/web',
      );
      expect(parsedDepth5?.paths['@cfg/*']).toEqual(['apps/web/src/*']);

      // Fallback from root reference: '@/*' -> apps/web/src/* and '*' -> shared/fallback/*
      const rootRes = resolveImports(imports, 'root.ts', ctx);
      expect(rootRes[0]?.resolvedPath).toBe('apps/web/src/components/Btn.ts');
      // First candidate '@/*' does not match 'legacy/util', so falls back to '*' -> shared/fallback/legacy/util.ts.
      expect(rootRes[2]?.resolvedPath).toBe('shared/fallback/legacy/util.ts');

      // Subdirectory jsconfig.json fallback when tsconfig.json is absent
      const jsRes = resolveImports(
        extractImports('js-app/src/app.js', "import { h } from 'helper';").imports,
        'js-app/src/app.js',
        ctx,
      );
      expect(jsRes[0]?.resolvedPath).toBe('js-app/src/helper.js');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('extracts whitespace-free ES imports/exports and require.resolve()', () => {
    const src = [
      "import{x}from'./a';",
      "import type{T}from'./types';",
      "import Foo,{Bar}from'./combo';",
      "export*from'./b';",
      "export*as ns from'./c';",
      "import'./side-effect';",
      "const p = require.resolve('./resolved-mod');",
      "const q = require.resolve('./with-opts', { paths: ['.'] });",
    ].join('\n');
    const { imports } = extractImports('src/index.ts', src);
    expect(imports.map((i) => i.specifier)).toEqual([
      './a',
      './types',
      './combo',
      './b',
      './c',
      './side-effect',
      './resolved-mod',
      './with-opts',
    ]);
  });

  it('resolves Cargo [workspace] members and path dependencies across crates', () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-ws-cargo-'));
    try {
      mkdirSync(join(ws, 'crates/domain/src'), { recursive: true });
      mkdirSync(join(ws, 'crates/infra/src'), { recursive: true });
      mkdirSync(join(ws, 'crates/app/src'), { recursive: true });
      writeFileSync(
        join(ws, 'Cargo.toml'),
        ['[workspace]', 'members = [', '  "crates/*",', ']'].join('\n'),
      );
      mkdirSync(join(ws, 'crates/domain/custom'), { recursive: true });
      writeFileSync(
        join(ws, 'crates/domain/Cargo.toml'),
        [
          '[package]',
          'name = "my-domain"',
          '[lib]',
          'path = "custom/lib.rs"',
          '[dependencies]',
          'serde = "1.0"',
        ].join('\n'),
      );
      writeFileSync(
        join(ws, 'crates/infra/Cargo.toml'),
        [
          '[package]',
          'name = "my-infra"',
          '[dependencies]',
          'domain_pkg = { package = "my-domain", path = "../domain" }',
        ].join('\n'),
      );
      writeFileSync(join(ws, 'crates/domain/custom/lib.rs'), 'pub mod order;\n');
      writeFileSync(join(ws, 'crates/domain/custom/order.rs'), 'pub struct Order;\n');
      writeFileSync(join(ws, 'crates/infra/src/lib.rs'), 'pub mod pg;\n');
      writeFileSync(join(ws, 'crates/infra/src/pg.rs'), 'pub struct PgRepo;\n');
      writeFileSync(join(ws, 'crates/app/Cargo.toml'), '[package]\nname = "my-app"\n');
      writeFileSync(join(ws, 'crates/app/src/main.rs'), '');

      const ctx = loadWorkspaceResolveContext(ws);
      const appRes = resolveImports(
        extractImports(
          'crates/app/src/main.rs',
          ['use my_infra::pg::PgRepo;', 'use tokio::runtime::Runtime;'].join('\n'),
        ).imports,
        'crates/app/src/main.rs',
        ctx,
      );
      expect(appRes[0]?.resolvedPath).toBe('crates/infra/src/pg.rs');
      expect(appRes[1]?.packageName).toBe('tokio');

      const infraRes = resolveImports(
        extractImports('crates/infra/src/lib.rs', 'use domain_pkg::order::Order;').imports,
        'crates/infra/src/lib.rs',
        ctx,
      );
      expect(infraRes[0]?.resolvedPath).toBe('crates/domain/custom/order.rs');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('resolves Dart workspace and path: sibling dependencies across pubspec.yaml manifests', () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-ws-dart-'));
    try {
      mkdirSync(join(ws, 'packages/domain/lib'), { recursive: true });
      mkdirSync(join(ws, 'packages/app/lib'), { recursive: true });
      writeFileSync(
        join(ws, 'pubspec.yaml'),
        ['name: mono_root', 'workspace:', '  - packages/domain', '  - packages/app'].join('\n'),
      );
      writeFileSync(join(ws, 'packages/domain/pubspec.yaml'), 'name: core_domain\n');
      writeFileSync(join(ws, 'packages/domain/lib/order.dart'), 'class Order {}\n');
      writeFileSync(
        join(ws, 'packages/app/pubspec.yaml'),
        ['name: app_client', 'dependencies:', '  core_domain:', '    path: ../domain'].join('\n'),
      );

      const ctx = loadWorkspaceResolveContext(ws);
      const resolved = resolveImports(
        extractImports(
          'packages/app/lib/main.dart',
          ["import 'package:core_domain/order.dart';", "import 'package:http/http.dart';"].join(
            '\n',
          ),
        ).imports,
        'packages/app/lib/main.dart',
        ctx,
      );
      expect(resolved[0]?.resolvedPath).toBe('packages/domain/lib/order.dart');
      expect(resolved[1]?.packageName).toBe('http');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('resolves Python pyproject.toml / nested monorepo roots and importlib / __import__ calls', () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-ws-py-'));
    try {
      mkdirSync(join(ws, 'services/billing/src/billing_core'), { recursive: true });
      mkdirSync(join(ws, 'backend/shared'), { recursive: true });
      writeFileSync(
        join(ws, 'pyproject.toml'),
        ['[tool.setuptools.packages.find]', 'where = ["services/billing/src", "backend"]'].join(
          '\n',
        ),
      );
      writeFileSync(join(ws, 'services/billing/src/billing_core/__init__.py'), '');
      writeFileSync(join(ws, 'services/billing/src/billing_core/invoice.py'), '');
      writeFileSync(join(ws, 'backend/shared/__init__.py'), '');

      const ctx = loadWorkspaceResolveContext(ws);
      const src = [
        'import importlib',
        "mod = importlib.import_module('billing_core.invoice')",
        "rel = importlib.import_module('.invoice', 'billing_core')",
        "dyn = __import__('shared')",
        "ext = importlib.import_module('requests')",
      ].join('\n');
      const { imports } = extractImports('services/billing/src/billing_core/api.py', src);
      const resolved = resolveImports(imports, 'services/billing/src/billing_core/api.py', ctx);
      expect(resolved.find((r) => r.specifier === 'billing_core.invoice')?.resolvedPath).toBe(
        'services/billing/src/billing_core/invoice.py',
      );
      expect(
        resolved.filter((r) => r.resolvedPath === 'services/billing/src/billing_core/invoice.py'),
      ).toHaveLength(2);
      expect(resolved.find((r) => r.specifier === 'shared')?.resolvedPath).toBe(
        'backend/shared/__init__.py',
      );
      expect(resolved.find((r) => r.specifier === 'requests')?.packageName).toBe('requests');

      // Hatch single-segment `packages = ["mypkg"]` must not register repo root `.` as a source root,
      // while nested manifests preserve their relative package directory.
      expect(
        parsePyprojectRoots('[tool.hatch.build.targets.wheel]\npackages = ["mypkg"]', ''),
      ).toEqual([]);
      expect(
        parsePyprojectRoots(
          '[tool.hatch.build.targets.wheel]\npackages = ["mypkg"]',
          'services/app',
        ),
      ).toEqual(['services/app']);

      // Monorepo container heuristic discovers nested Python package containers (e.g. services/<pkg>).
      const monorepoCtx = loadWorkspaceResolveContext(ws, {
        knownFiles: new Set([
          'services/orders/orders_core/__init__.py',
          'services/a/src/app/db.py',
          'services/b/src/app/db.py',
          'services/b/src/app/api.py',
        ]),
      });
      expect(monorepoCtx.pythonRoots).toContain('services/orders');

      // Prefer the importing service's own source root over sibling monorepo services with same-named modules.
      const { imports: pySvcImports } = extractImports(
        'services/b/src/app/api.py',
        'import app.db\n',
      );
      const pySvcRes = resolveImports(pySvcImports, 'services/b/src/app/api.py', monorepoCtx);
      expect(pySvcRes[0]?.resolvedPath).toBe('services/b/src/app/db.py');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('handles Kotlin backticks, Java->Kotlin targets, C# 12 generic using aliases, and raw-string backslashes', () => {
    // 1. Raw triple-quoted strings ending with backslash in Kotlin, C# 11 (3 and 4 quotes), and Dart r"""
    const ktRaw = [
      'package com.acme.adapters.`in`',
      'val s = """trailing backslash \\"""',
      'import com.acme.adapters.`in`.Controller',
    ].join('\n');
    const ktParsed = extractImports('src/main/kotlin/com/acme/adapters/in/Web.kt', ktRaw);
    expect(ktParsed.meta.declaredPackage).toBe('com.acme.adapters.in');
    expect(ktParsed.imports.map((i) => i.specifier)).toEqual(['com.acme.adapters.in.Controller']);

    // Kotlin empty raw string `""""""` closes at 3 quotes rather than consuming 6 as C# variable-width delimiters.
    const ktEmptyRaw = ['@file:Suppress("""""")', 'package app', 'import infra.Database'].join(
      '\n',
    );
    const ktEmptyParsed = extractImports('src/main/kotlin/app/Svc.kt', ktEmptyRaw);
    expect(ktEmptyParsed.meta.declaredPackage).toBe('app');
    expect(ktEmptyParsed.imports.map((i) => i.specifier)).toEqual(['infra.Database']);

    const csRaw = [
      'namespace App.Handlers;',
      'const s1 = """raw \\""";',
      'const s2 = """"quoted """ inside \\"""";',
      'using Repo = Infra.Repo<Order>;',
      'using GlobalRepo = global::Infra.Audit.Store<int, string>;',
    ].join('\n');
    const csParsed = extractImports('App/Handlers/Create.cs', csRaw);
    expect(csParsed.imports.map((i) => i.specifier)).toEqual(['Infra.Repo', 'Infra.Audit.Store']);

    const dartRaw = [
      'final a = r"""raw \\""";',
      "final b = r'single \\';",
      "import 'package:app/domain/order.dart';",
    ].join('\n');
    const dartParsed = extractImports('lib/main.dart', dartRaw);
    expect(dartParsed.imports.map((i) => i.specifier)).toEqual(['package:app/domain/order.dart']);

    // 2. Java -> Kotlin cross-language resolution + Kotlin backtick target
    const ws = mkdtempSync(join(tmpdir(), 'vor-ws-jvm-'));
    try {
      mkdirSync(join(ws, 'src/main/kotlin/com/acme/adapters/in'), { recursive: true });
      mkdirSync(join(ws, 'src/main/java/com/acme/domain'), { recursive: true });
      writeFileSync(
        join(ws, 'src/main/kotlin/com/acme/adapters/in/Controller.kt'),
        'class Controller\n',
      );
      const ctx = loadWorkspaceResolveContext(ws);
      const { imports, meta } = extractImports(
        'src/main/java/com/acme/domain/OrderService.java',
        'package com.acme.domain;\nimport com.acme.adapters.in.Controller;\n',
      );
      const res = resolveImport(
        imports[0]!,
        'src/main/java/com/acme/domain/OrderService.java',
        ctx,
        meta,
      );
      expect(res.resolvedPath).toBe('src/main/kotlin/com/acme/adapters/in/Controller.kt');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('tracks isTypeOnly (TS & Python TYPE_CHECKING), isReExport, Rust #[cfg(test)], and cached prefix lookups', () => {
    // 1. TypeScript type-only vs mixed runtime imports + re-export flag
    const tsSrc = [
      "import type { Order } from './domain/order';",
      "export type { User } from './domain/user';",
      "import { type Id, type Stamp as S } from './domain/ids';",
      "import { type Helper, run } from './infra/runner';",
      "import Def, { type Opts } from './infra/default';",
      "export * from './shared/facade';",
    ].join('\n');
    const tsExtracted = extractImports('src/app/service.ts', tsSrc).imports;
    expect(tsExtracted.find((i) => i.specifier === './domain/order')?.isTypeOnly).toBe(true);
    expect(tsExtracted.find((i) => i.specifier === './domain/user')?.isTypeOnly).toBe(true);
    expect(tsExtracted.find((i) => i.specifier === './domain/user')?.isReExport).toBe(true);
    expect(tsExtracted.find((i) => i.specifier === './domain/ids')?.isTypeOnly).toBe(true);
    expect(tsExtracted.find((i) => i.specifier === './infra/runner')?.isTypeOnly).toBeUndefined();
    expect(tsExtracted.find((i) => i.specifier === './infra/default')?.isTypeOnly).toBeUndefined();
    expect(tsExtracted.find((i) => i.specifier === './shared/facade')?.isReExport).toBe(true);

    // 2. Python if TYPE_CHECKING: / if typing.TYPE_CHECKING: blocks + else branch staying runtime
    const pySrc = [
      'import typing',
      'from typing import TYPE_CHECKING',
      'if TYPE_CHECKING:',
      '    from infra import repo',
      '    import infra.db',
      'else:',
      '    from runtime_pkg import live',
      'if typing.TYPE_CHECKING: import solo.mod',
      'from app import service',
    ].join('\n');
    const pyCtx = {
      knownFiles: new Set([
        'infra/__init__.py',
        'infra/repo.py',
        'infra/db.py',
        'runtime_pkg/__init__.py',
        'solo/mod.py',
        'app/service.py',
      ]),
    };
    const pyResolved = resolveImports(
      extractImports('app/usecase.py', pySrc).imports,
      'app/usecase.py',
      pyCtx,
    );
    expect(pyResolved.find((r) => r.resolvedPath === 'infra/repo.py')?.isTypeOnly).toBe(true);
    expect(pyResolved.find((r) => r.resolvedPath === 'infra/db.py')?.isTypeOnly).toBe(true);
    expect(pyResolved.find((r) => r.resolvedPath === 'solo/mod.py')?.isTypeOnly).toBe(true);
    expect(pyResolved.find((r) => r.resolvedPath === 'runtime_pkg')?.isTypeOnly).toBeUndefined();
    expect(pyResolved.find((r) => r.resolvedPath === 'app/service.py')?.isTypeOnly).toBeUndefined();

    // 3. Rust #[cfg(test)] inline modules & attributes vs #[cfg(not(test))] + pub use
    const rsSrc = [
      'pub use crate::domain::Order;',
      '#[cfg(not(test))]',
      'use crate::infra::ProdDb;',
      '#[cfg(all(test, feature = "mock"))]',
      'use mockall::automock;',
      '#[cfg(test)]',
      'mod tests {',
      '    use super::*;',
      '    use crate::infra::TestFixture;',
      '    mod test_helpers;',
      '}',
    ].join('\n');
    const rsImports = extractImports('src/domain/order.rs', rsSrc).imports;
    const prodPub = rsImports.find((i) => i.specifier === 'crate::domain::Order');
    expect(prodPub?.isReExport).toBe(true);
    expect(prodPub?.isTestOnly).toBeUndefined();
    expect(
      rsImports.find((i) => i.specifier === 'crate::infra::ProdDb')?.isTestOnly,
    ).toBeUndefined();
    expect(rsImports.find((i) => i.specifier === 'mockall::automock')?.isTestOnly).toBe(true);
    expect(rsImports.find((i) => i.specifier === 'crate::infra::TestFixture')?.isTestOnly).toBe(
      true,
    );
    expect(rsImports.find((i) => i.specifier === 'mod:test_helpers')?.isTestOnly).toBe(true);

    // 4. Cached prefix & Rust single-file lookups work consistently with knownFiles + extraFiles
    const prefixCtx = {
      knownFiles: new Set(['src/main/java/com/acme/shared/Helper.java', 'crates/a/src/bin/cli.rs']),
      extraFiles: new Set(['src/main/java/com/acme/extra/NewUtil.java']),
    };
    const javaRes = resolveImport(
      extractImports('src/main/java/com/acme/App.java', 'import com.acme.extra.*;').imports[0]!,
      'src/main/java/com/acme/App.java',
      prefixCtx,
      { declaredPackage: 'com.acme' },
    );
    expect(javaRes.resolvedPath).toBe('src/main/java/com/acme/extra');
  });
});
