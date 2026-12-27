import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { detectRepoArchitecture } from '../../architecture/detect.js';
import { parseExternalArchitectureYamlStrict } from '../../architecture/loader.js';
import { resolveArchitectureSpec } from '../../architecture/presets.js';
import {
  buildRepoArchitectureGraph,
  explainFileArchitecture,
  runRepoArchitectureCheck,
} from '../../architecture/repo-scan.js';
import {
  renderArchCheck,
  renderArchCheckGitHub,
  renderArchCheckSarif,
  renderArchExplain,
  renderArchGraphDot,
  renderArchGraphMermaid,
  renderArchPresets,
} from './arch.js';

describe('vor arch renderers', () => {
  it('renders presets overview', () => {
    const out = renderArchPresets();
    expect(out).toContain('hexagonal');
    expect(out).toContain('ddd');
    expect(out).toContain('modular-monolith');
  });

  it('renders check pass/fail output and explain output cleanly without emoji', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-arch-cli-'));
    try {
      mkdirSync(join(ws, 'src/domain'), { recursive: true });
      mkdirSync(join(ws, 'src/adapters/out'), { recursive: true });
      writeFileSync(join(ws, 'src/adapters/out/db.ts'), 'export const db = {};\n');
      writeFileSync(
        join(ws, 'src/domain/order.ts'),
        "import { db } from '../adapters/out/db';\nexport const x = db;\n",
      );

      const spec = resolveArchitectureSpec({
        ...DEFAULT_CONFIG.architecture,
        enabled: true,
        preset: 'hexagonal',
      });
      const checkRes = await runRepoArchitectureCheck({ workspaceDir: ws, spec });
      const checkRendered = renderArchCheck(checkRes);
      expect(checkRendered).toContain('FAIL');
      expect(checkRendered).toContain('arch:layer:domain-to-adapters_out');
      expect(checkRendered).toContain('src/domain/order.ts:1');

      const explainRes = explainFileArchitecture(ws, 'src/domain/order.ts', spec);
      const explainRendered = renderArchExplain(explainRes);
      expect(explainRendered).toContain('Layer: domain');
      expect(explainRendered).toContain('VIOLATION');
      expect(explainRendered).toContain('adapters_out');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('enforces scoped contexts.shared and !pattern composition-root exemptions via runRepoArchitectureCheck', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-arch-e2e-'));
    try {
      mkdirSync(join(ws, 'src/modules/orders'), { recursive: true });
      mkdirSync(join(ws, 'src/modules/billing/common'), { recursive: true });
      mkdirSync(join(ws, 'src/modules/shared'), { recursive: true });
      mkdirSync(join(ws, 'src/domain'), { recursive: true });

      writeFileSync(join(ws, 'src/modules/shared/money.ts'), 'export const cents = 100;\n');
      writeFileSync(
        join(ws, 'src/modules/billing/common/internal.ts'),
        'export const secret = 42;\n',
      );
      writeFileSync(
        join(ws, 'src/modules/orders/app.ts'),
        [
          "import { cents } from '../shared/money';",
          "import { secret } from '../billing/common/internal';",
          'export const total = cents + secret;',
        ].join('\n'),
      );
      writeFileSync(
        join(ws, 'src/domain/container.ts'),
        "import { Pool } from 'pg';\nexport const pool = new Pool();\n",
      );

      const spec = resolveArchitectureSpec({
        ...DEFAULT_CONFIG.architecture,
        enabled: true,
        preset: 'modular-monolith',
        root: 'src',
        layers: {
          domain: {
            paths: ['src/domain/**', '!src/domain/container.ts'],
            forbid_packages: ['pg'],
          },
        },
      });

      const res = await runRepoArchitectureCheck({ workspaceDir: ws, spec });
      expect(res.violations).toHaveLength(1);
      expect(res.violations[0]?.file_path).toBe('src/modules/orders/app.ts');
      expect(res.violations[0]?.rule_id).toBe('arch:context-boundary');
      expect(res.violations[0]?.line).toBe(2);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('renders valid SARIF 2.1.0, GitHub workflow annotations, and Mermaid/DOT graphs', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-arch-formats-'));
    try {
      mkdirSync(join(ws, 'src/domain'), { recursive: true });
      mkdirSync(join(ws, 'src/adapters/out'), { recursive: true });
      mkdirSync(join(ws, 'src/extra'), { recursive: true });
      writeFileSync(join(ws, 'src/adapters/out/db.ts'), 'export const db = {};\n');
      writeFileSync(
        join(ws, 'src/domain/order.ts'),
        "import { db } from '../adapters/out/db';\nexport const x = db;\n",
      );
      writeFileSync(join(ws, 'src/extra/orphan.ts'), 'export const o = 1;\n');

      const spec = resolveArchitectureSpec({
        ...DEFAULT_CONFIG.architecture,
        enabled: true,
        preset: 'hexagonal',
      });
      const checkRes = await runRepoArchitectureCheck({ workspaceDir: ws, spec });
      const textOut = renderArchCheck({ ...checkRes, stale_baseline_count: 2 });
      expect(textOut).toContain('Stale baseline entries: 2');
      expect(textOut).toContain('src/extra (1)');

      const sarif = JSON.parse(renderArchCheckSarif(checkRes)) as {
        version: string;
        runs: Array<{
          tool: { driver: { name: string; rules: Array<{ id: string }> } };
          results: Array<{
            ruleId: string;
            level: string;
            locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }>;
            partialFingerprints: { primaryLocationLineHash: string };
          }>;
        }>;
      };
      expect(sarif.version).toBe('2.1.0');
      expect(sarif.runs[0]?.tool.driver.name).toBe('vor-architecture');
      expect(sarif.runs[0]?.results[0]?.ruleId).toBe('arch:layer:domain-to-adapters_out');
      expect(sarif.runs[0]?.results[0]?.level).toBe('error');
      expect(sarif.runs[0]?.results[0]?.locations[0]?.physicalLocation.artifactLocation.uri).toBe(
        'src/domain/order.ts',
      );
      expect(sarif.runs[0]?.results[0]?.partialFingerprints.primaryLocationLineHash).toBeTruthy();

      const gh = renderArchCheckGitHub(checkRes);
      expect(gh).toContain(
        '::error file=src/domain/order.ts,line=1,title=arch%3Alayer%3Adomain-to-adapters_out%3A',
      );

      const graph = await buildRepoArchitectureGraph({ workspaceDir: ws, spec });
      const mermaid = renderArchGraphMermaid(graph);
      expect(mermaid).toContain('flowchart LR');
      expect(mermaid).toContain('layer_domain -.->');
      expect(mermaid).toContain('linkStyle 0 stroke:#e53935');
      expect(mermaid).toContain('%% Unclassified (1): src/extra (1)');

      const dot = renderArchGraphDot(graph);
      expect(dot).toContain('digraph vor_architecture');
      expect(dot).toContain('color="red"');
      expect(dot).toContain('// Unclassified (1): src/extra (1)');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('auto-detects built-in hexagonal preset vs custom fallback and suggested excludes', () => {
    const hexWs = mkdtempSync(join(tmpdir(), 'vor-detect-hex-'));
    const customWs = mkdtempSync(join(tmpdir(), 'vor-detect-custom-'));
    try {
      mkdirSync(join(hexWs, 'src/domain'), { recursive: true });
      mkdirSync(join(hexWs, 'src/ports'), { recursive: true });
      mkdirSync(join(hexWs, 'src/adapters/out'), { recursive: true });
      mkdirSync(join(hexWs, 'scripts'), { recursive: true });
      writeFileSync(join(hexWs, 'tsconfig.json'), '{}');
      writeFileSync(join(hexWs, 'src/domain/order.ts'), 'export const a = 1;\n');
      writeFileSync(join(hexWs, 'src/ports/repo.ts'), 'export const b = 2;\n');
      writeFileSync(join(hexWs, 'src/adapters/out/pg.ts'), 'export const c = 3;\n');
      writeFileSync(join(hexWs, 'scripts/seed.ts'), 'export const s = 4;\n');

      const rec = detectRepoArchitecture(hexWs);
      expect(rec.preset).toBe('hexagonal');
      expect(rec.root).toBe('src');
      expect(rec.languages).toContain('typescript');
      expect(rec.manifests).toContain('tsconfig.json');
      expect(rec.suggested_excludes).toEqual(['scripts/**']);
      const parsedHex = parseExternalArchitectureYamlStrict(rec.yaml);
      expect(parsedHex.preset).toBe('hexagonal');

      mkdirSync(join(customWs, 'handlers'), { recursive: true });
      mkdirSync(join(customWs, 'models'), { recursive: true });
      writeFileSync(join(customWs, 'go.mod'), 'module example.com/app\n');
      writeFileSync(join(customWs, 'handlers/http.go'), 'package handlers\n');
      writeFileSync(join(customWs, 'models/user.go'), 'package models\n');

      const layeredRec = detectRepoArchitecture(customWs);
      expect(layeredRec.preset).toBe('layered');
      expect(layeredRec.manifests).toContain('go.mod');

      const customOnlyWs = mkdtempSync(join(tmpdir(), 'vor-detect-custom-only-'));
      try {
        mkdirSync(join(customOnlyWs, 'billing'), { recursive: true });
        mkdirSync(join(customOnlyWs, 'shipping'), { recursive: true });
        writeFileSync(join(customOnlyWs, 'go.mod'), 'module example.com/custom\n');
        writeFileSync(join(customOnlyWs, 'billing/invoice.go'), 'package billing\n');
        writeFileSync(join(customOnlyWs, 'shipping/parcel.go'), 'package shipping\n');

        const customRec = detectRepoArchitecture(customOnlyWs);
        expect(customRec.preset).toBe('custom');
        expect(customRec.custom_layers).toHaveProperty('billing');
        expect(customRec.custom_layers).toHaveProperty('shipping');
        const parsedCustom = parseExternalArchitectureYamlStrict(customRec.yaml);
        expect(parsedCustom.preset).toBe('custom');
      } finally {
        rmSync(customOnlyWs, { recursive: true, force: true });
      }
    } finally {
      rmSync(hexWs, { recursive: true, force: true });
      rmSync(customWs, { recursive: true, force: true });
    }
  });
});
