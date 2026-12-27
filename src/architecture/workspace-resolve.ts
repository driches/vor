/**
 * Outbound adapter loading `WorkspaceResolveContext` from a local repository
 * directory via `node:fs` and attaching a `WorkspaceFsProbe` so
 * `src/architecture/imports.ts` remains pure domain logic (zero `node:fs`).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import type { WorkspaceDirEntry, WorkspaceFsProbe } from '../ports/runtime.js';
import { matchesGlob } from './glob.js';
import {
  existsRepoFile,
  getPythonRootsFromKnownFiles,
  matchesWorkspaceDirGlobs,
  parseCargoManifest,
  parseGoModModule,
  parseTsConfigContent,
  resolveRustLibTargetFromManifest,
  type WorkspaceResolveContext,
} from './imports.js';
import {
  parsePackageJsonInfo,
  parsePnpmWorkspacePatterns,
  parsePubspecInfo,
  parsePyprojectRoots,
  type WorkspaceNodePackage,
} from './workspaces.js';

const WORKSPACE_SCAN_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'vendor',
  'coverage',
  '.dart_tool',
  'target',
  '.venv',
  'venv',
]);

export const nodeWorkspaceFs: WorkspaceFsProbe = {
  readTextSync(absPath: string): string | null {
    try {
      return readFileSync(absPath, 'utf-8');
    } catch {
      return null; // optional workspace metadata file
    }
  },
  existsSync(absPath: string): boolean {
    try {
      return existsSync(absPath);
    } catch {
      return false; // directory probe failed
    }
  },
  isFileSync(absPath: string): boolean {
    try {
      return statSync(absPath).isFile();
    } catch {
      return false; // candidate path absent on disk
    }
  },
  readdirSync(absPath: string): WorkspaceDirEntry[] {
    return readdirSync(absPath, { withFileTypes: true });
  },
};

function readOptionalFile(workspaceDir: string, relPath: string): string | null {
  return nodeWorkspaceFs.readTextSync(resolve(workspaceDir, relPath));
}

function discoverDirsMatchingPatterns(
  workspaceDir: string,
  patterns: readonly string[],
  manifestName: string,
): string[] {
  const found: string[] = [];
  const visit = (absDir: string, relDir: string, depth: number): void => {
    if (depth > 5 || found.length >= 64) return;
    if (relDir && matchesWorkspaceDirGlobs(relDir, patterns)) {
      if (nodeWorkspaceFs.existsSync(resolve(absDir, manifestName))) {
        found.push(relDir);
      }
    }
    let entries: WorkspaceDirEntry[];
    try {
      entries = nodeWorkspaceFs.readdirSync(absDir);
    } catch {
      return; // Unreadable/permission-restricted workspace subtree; skip without aborting scan.
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        WORKSPACE_SCAN_SKIP_DIRS.has(entry.name)
      ) {
        continue;
      }
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      visit(resolve(absDir, entry.name), nextRel, depth + 1);
    }
  };
  visit(workspaceDir, '', 0);
  return found.sort();
}

export function loadWorkspaceResolveContext(
  workspaceDir?: string,
  opts: { knownFiles?: ReadonlySet<string> } = {},
): WorkspaceResolveContext {
  const ctx: WorkspaceResolveContext = {
    ...(workspaceDir !== undefined ? { workspaceDir, fs: nodeWorkspaceFs } : {}),
    ...(opts.knownFiles !== undefined ? { knownFiles: opts.knownFiles } : {}),
  };

  if (!workspaceDir) return ctx;

  const tsRaw =
    readOptionalFile(workspaceDir, 'tsconfig.json') ??
    readOptionalFile(workspaceDir, 'jsconfig.json');
  if (tsRaw) {
    const tsconfig = parseTsConfigContent(tsRaw, (rel) => readOptionalFile(workspaceDir, rel));
    if (tsconfig) ctx.tsconfig = tsconfig;
  }

  const goRaw = readOptionalFile(workspaceDir, 'go.mod');
  if (goRaw) {
    const goModule = parseGoModModule(goRaw);
    if (goModule) ctx.goModule = goModule;
  }

  const rootPkgRaw = readOptionalFile(workspaceDir, 'package.json');
  const rootPkgInfo = rootPkgRaw ? parsePackageJsonInfo(rootPkgRaw) : undefined;
  const declaredNpm = new Set<string>(rootPkgInfo?.declaredDependencies ?? []);
  const pnpmRaw = readOptionalFile(workspaceDir, 'pnpm-workspace.yaml');
  const pnpmPatterns = pnpmRaw ? parsePnpmWorkspacePatterns(pnpmRaw) : [];
  const wsPatterns = [...(rootPkgInfo?.workspaces ?? []), ...pnpmPatterns];
  if (
    wsPatterns.length > 0 ||
    (opts.knownFiles && [...opts.knownFiles].some((f) => f.endsWith('/package.json')))
  ) {
    const memberDirs = new Set<string>();
    if (opts.knownFiles) {
      for (const f of opts.knownFiles) {
        if (f === 'package.json' || !f.endsWith('/package.json')) continue;
        const dir = posix.dirname(f);
        if (wsPatterns.length === 0 || matchesWorkspaceDirGlobs(dir, wsPatterns)) {
          memberDirs.add(dir);
        }
      }
    } else if (wsPatterns.length > 0) {
      for (const dir of discoverDirsMatchingPatterns(workspaceDir, wsPatterns, 'package.json')) {
        memberDirs.add(dir);
      }
    }
    const pkgMap = new Map<string, WorkspaceNodePackage>();
    for (const dir of [...memberDirs].slice(0, 64)) {
      const memberRaw = readOptionalFile(workspaceDir, `${dir}/package.json`);
      const parsed = memberRaw ? parsePackageJsonInfo(memberRaw) : undefined;
      if (parsed?.declaredDependencies) {
        for (const dep of parsed.declaredDependencies) declaredNpm.add(dep);
      }
      if (parsed?.name && !pkgMap.has(parsed.name)) {
        pkgMap.set(parsed.name, {
          name: parsed.name,
          dir,
          ...(parsed.main ? { main: parsed.main } : {}),
          ...(parsed.exports ? { exports: parsed.exports } : {}),
        });
      }
    }
    if (pkgMap.size > 0) ctx.nodeWorkspacePackages = pkgMap;
  }
  if (declaredNpm.size > 0) {
    ctx.declaredNpmPackages = declaredNpm;
  }

  const cargoMap = new Map<string, { dir: string; rootFile: string }>();
  const existsLocal = (p: string) => existsRepoFile(p, ctx);
  const cargoDirs = new Set<string>();
  const rootCargoRaw = readOptionalFile(workspaceDir, 'Cargo.toml');
  const rootCargo = rootCargoRaw ? parseCargoManifest(rootCargoRaw, '') : undefined;
  if (rootCargo) {
    const own = resolveRustLibTargetFromManifest(rootCargo, '', existsLocal);
    if (own) cargoMap.set(own.crateName, { dir: own.dir, rootFile: own.rootFile });
    for (const dep of rootCargo.pathDeps ?? []) {
      cargoDirs.add(dep.depDir);
    }
    if (rootCargo.workspaceMembers && rootCargo.workspaceMembers.length > 0) {
      const excludes = rootCargo.workspaceExclude ?? [];
      if (opts.knownFiles) {
        for (const f of opts.knownFiles) {
          if (!f.endsWith('/Cargo.toml')) continue;
          const dir = posix.dirname(f);
          if (
            rootCargo.workspaceMembers.some((p) => matchesGlob(dir, p)) &&
            !excludes.some((ex) => matchesGlob(dir, ex))
          ) {
            cargoDirs.add(dir);
          }
        }
      } else {
        for (const dir of discoverDirsMatchingPatterns(
          workspaceDir,
          [...rootCargo.workspaceMembers, ...excludes.map((e) => `!${e}`)],
          'Cargo.toml',
        )) {
          cargoDirs.add(dir);
        }
      }
    }
  }
  if (opts.knownFiles && cargoDirs.size === 0) {
    for (const f of opts.knownFiles) {
      if (f.endsWith('/Cargo.toml')) {
        cargoDirs.add(posix.dirname(f));
      }
    }
  }
  for (const dir of [...cargoDirs].slice(0, 64)) {
    const cRaw = readOptionalFile(workspaceDir, dir ? `${dir}/Cargo.toml` : 'Cargo.toml');
    if (!cRaw) continue;
    const cInfo = parseCargoManifest(cRaw, dir);
    const lib = resolveRustLibTargetFromManifest(cInfo, dir, existsLocal);
    if (lib && !cargoMap.has(lib.crateName)) {
      cargoMap.set(lib.crateName, { dir: lib.dir, rootFile: lib.rootFile });
    }
  }
  if (cargoMap.size > 0) ctx.cargoWorkspaceCrates = cargoMap;

  const dartPkgDirs = new Set<string>();
  const dartWorkspaceMap = new Map<string, string>();
  const pubRaw = readOptionalFile(workspaceDir, 'pubspec.yaml');
  if (pubRaw) {
    const rootPub = parsePubspecInfo(pubRaw, '');
    if (rootPub.name) {
      ctx.dartPackage = rootPub.name;
      if (rootPub.workspaceDirs.length > 0 || rootPub.pathDeps.length > 0) {
        dartWorkspaceMap.set(rootPub.name, '');
      }
    }
    for (const d of rootPub.workspaceDirs) dartPkgDirs.add(d);
    for (const dep of rootPub.pathDeps) {
      if (!dartWorkspaceMap.has(dep.name)) dartWorkspaceMap.set(dep.name, dep.dir);
      dartPkgDirs.add(dep.dir);
    }
  }
  for (const dir of [...dartPkgDirs].slice(0, 64)) {
    const rel = dir ? `${dir}/pubspec.yaml` : 'pubspec.yaml';
    const dRaw = readOptionalFile(workspaceDir, rel);
    if (!dRaw) continue;
    const info = parsePubspecInfo(dRaw, dir);
    if (info.name && !dartWorkspaceMap.has(info.name)) {
      dartWorkspaceMap.set(info.name, dir);
    }
  }
  if (dartWorkspaceMap.size > 0) ctx.dartWorkspacePackages = dartWorkspaceMap;

  const pyRoots = new Set<string>();
  const rootPyproject = readOptionalFile(workspaceDir, 'pyproject.toml');
  if (rootPyproject) {
    for (const r of parsePyprojectRoots(rootPyproject, '')) pyRoots.add(r);
  }
  if (opts.knownFiles) {
    let seenPyprojects = 0;
    for (const f of opts.knownFiles) {
      if (f.endsWith('/pyproject.toml') && seenPyprojects < 32) {
        seenPyprojects += 1;
        const dir = posix.dirname(f);
        const raw = readOptionalFile(workspaceDir, f);
        if (raw) {
          for (const r of parsePyprojectRoots(raw, dir)) pyRoots.add(r);
        }
      }
    }
    for (const r of getPythonRootsFromKnownFiles(opts.knownFiles)) {
      pyRoots.add(r);
    }
  }
  if (pyRoots.size > 0) ctx.pythonRoots = [...pyRoots];

  return ctx;
}
