/**
 * Outbound Node.js / git adapter implementing `VisualizationWorkspacePort` for
 * `src/visualization/graph-builder.ts`.
 *
 * Kept strictly free of `application` imports (spec resolution lives in
 * `src/composition/visualization.ts`).
 */

import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync, type Dirent } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { normalizePath } from '../architecture/glob.js';
import type { VisualizationWorkspacePort } from '../ports/visualization.js';
import { isSafeRelativePath } from '../util/path-safety.js';

const WALK_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'vendor',
  'coverage',
  '__generated__',
  '.venv',
  'venv',
  'target',
  'bin',
  'obj',
  '.dart_tool',
]);

function enumerateWorkspaceFiles(workspaceDir: string): string[] {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      {
        cwd: workspaceDir,
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return out
      .split('\0')
      .map((p) => normalizePath(p))
      .filter(Boolean);
  } catch {
    // Non-git directory fallback: walk filesystem while pruning heavy build outputs.
    const files: string[] = [];
    const walk = (dir: string, relBase: string): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return; // unreadable or vanished directory during walk
      }
      for (const entry of entries) {
        const isCargoBinDir =
          entry.name === 'bin' && (relBase === 'src' || relBase.endsWith('/src'));
        if (WALK_SKIP_DIRS.has(entry.name) && !isCargoBinDir) continue;
        if (entry.isSymbolicLink()) continue;
        const abs = join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(abs, rel);
        } else if (entry.isFile()) {
          files.push(normalizePath(rel));
        }
      }
    };
    walk(workspaceDir, '');
    return files;
  }
}

export function createNodeVisualizationWorkspacePort(): VisualizationWorkspacePort {
  return {
    listFiles: enumerateWorkspaceFiles,
    readTextFile(workspaceDir: string, relPath: string, maxBytes: number): string | null {
      if (!isSafeRelativePath(workspaceDir, relPath)) return null;
      try {
        const realRoot = realpathSync(resolve(workspaceDir));
        const abs = resolve(workspaceDir, relPath);
        const st = lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
        // `lstatSync` only checks the leaf entry; verify the resolved realpath stays
        // inside `realRoot` so symlinked ancestor directories cannot escape the
        // workspace; addressing #206 (review 5069159474).
        const realTarget = realpathSync(abs);
        const relReal = relative(realRoot, realTarget);
        if (!relReal || relReal.startsWith('..') || isAbsolute(relReal)) return null;
        return readFileSync(realTarget, 'utf-8');
      } catch {
        return null; // deleted or unreadable file in dirty working tree
      }
    },
  };
}
