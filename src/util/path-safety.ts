/**
 * Pure path-confinement helper shared across loaders, caches, and CLI adapters.
 */

import { isAbsolute, relative, resolve } from 'node:path';

/**
 * Confinement check preventing `../` traversal or absolute paths from reading
 * or writing files outside the workspace root.
 */
export function isSafeRelativePath(workspaceDir: string, relPath: string): boolean {
  if (!relPath || relPath.trim().length === 0 || isAbsolute(relPath)) return false;
  const root = resolve(workspaceDir);
  const target = resolve(root, relPath);
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}
