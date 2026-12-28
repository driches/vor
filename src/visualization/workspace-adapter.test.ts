import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodeVisualizationWorkspacePort } from './workspace-adapter.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vor-vis-adapter-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('createNodeVisualizationWorkspacePort', () => {
  it('lists regular files while skipping node_modules and symlinks', () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'node_modules/pkg'), { recursive: true });
    writeFileSync(join(dir, 'src/index.ts'), 'export const ok = true;\n', 'utf-8');
    writeFileSync(join(dir, 'node_modules/pkg/index.js'), 'module.exports = {};\n', 'utf-8');
    symlinkSync(join(dir, 'src/index.ts'), join(dir, 'src/link.ts'));

    const port = createNodeVisualizationWorkspacePort();
    const files = port.listFiles(dir);

    expect(files).toContain('src/index.ts');
    expect(files).not.toContain('node_modules/pkg/index.js');
    expect(files).not.toContain('src/link.ts');
  });

  it('reads safe files and rejects traversal, symlinks, and oversized files', () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/small.ts'), 'export const s = 1;\n', 'utf-8');
    writeFileSync(join(dir, 'src/large.ts'), 'x'.repeat(200), 'utf-8');
    writeFileSync(join(outside, 'secret.ts'), 'secret', 'utf-8');
    symlinkSync(join(outside, 'secret.ts'), join(dir, 'src/evil-link.ts'));

    const port = createNodeVisualizationWorkspacePort();

    expect(port.readTextFile(dir, 'src/small.ts', 1024)).toBe('export const s = 1;\n');
    expect(port.readTextFile(dir, '../secret.ts', 1024)).toBeNull();
    expect(port.readTextFile(dir, 'src/evil-link.ts', 1024)).toBeNull();
    expect(port.readTextFile(dir, 'src/large.ts', 50)).toBeNull();
    expect(port.readTextFile(dir, 'src/missing.ts', 1024)).toBeNull();
  });

  it('rejects files reached through a symlinked ancestor directory escaping the workspace', () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    writeFileSync(join(outside, 'secret.ts'), 'export const leaked = true;\n', 'utf-8');
    symlinkSync(outside, join(dir, 'src'));

    const port = createNodeVisualizationWorkspacePort();
    expect(port.readTextFile(dir, 'src/secret.ts', 1024)).toBeNull();
  });
});
