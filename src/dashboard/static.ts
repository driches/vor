/**
 * Static-asset handling for the dashboard. The Svelte SPA is built by Vite to
 * `dist/dashboard/` and shipped in the npm package. At runtime we materialize it
 * under the user's home dot-dir (`~/.vor/dashboard/<version>/`) and serve from
 * there, so the served assets live alongside the rest of VOR's local state.
 */

import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { vorHome } from '../util/vor-home.js';
import {
  DASHBOARD_ASSET_SECURITY_HEADERS,
  DASHBOARD_HTML_SECURITY_HEADERS,
  buildSecurityHeaders,
} from '../local/http/headers.js';

/**
 * Directory of this module. In the shipped CJS bundle (dist/cli.js) `__dirname`
 * is `dist/`; under ESM (tsx dev, vitest) we derive it from import.meta.url.
 * esbuild leaves import.meta.url empty in CJS, but that branch is never taken
 * there because __dirname is defined.
 */
function thisDir(): string {
  // `typeof require` is constant-folded to true by esbuild in the CJS bundle,
  // so the import.meta.url branch is dropped there (no empty-import-meta).
  if (typeof require !== 'undefined') return __dirname;
  return fileURLToPath(new URL('.', import.meta.url));
}
const moduleDir = thisDir();

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function contentTypeFor(path: string): string {
  const dot = path.lastIndexOf('.');
  const ext = dot >= 0 ? path.slice(dot).toLowerCase() : '';
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/**
 * Locate the Vite-built SPA shipped with the install. Tries the bundled layout
 * (dist/cli.js sibling `dashboard/`) first, then the repo-dev layout
 * (src/dashboard → repo `dist/dashboard`). Returns null when neither exists,
 * which means the dashboard hasn't been built yet.
 */
export function findPackagedAssets(): string | null {
  const candidates = [
    join(moduleDir, 'dashboard'), // bundled: dist/cli.js → dist/dashboard
    resolve(moduleDir, '..', '..', 'dist', 'dashboard'), // tsx dev: src/dashboard → dist/dashboard
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir;
  }
  return null;
}

/**
 * Copy `packaged` dashboard assets into `target` when missing or stale (based
 * on `index.html`, which changes whenever Vite emits new hashed bundles).
 * Returns true when a copy was performed.
 */
export function syncDashboardAssets(packaged: string, target: string): boolean {
  const srcIndex = join(packaged, 'index.html');
  const dstIndex = join(target, 'index.html');
  const needsCopy =
    !existsSync(dstIndex) || readFileSync(srcIndex, 'utf-8') !== readFileSync(dstIndex, 'utf-8');
  if (needsCopy) {
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    cpSync(packaged, target, { recursive: true });
    return true;
  }
  return false;
}

/**
 * Copy the packaged assets into `~/.vor/dashboard/<version>` (once per version
 * or when rebuilt `index.html` differs) and return that directory. Throws a
 * clear, actionable error when the SPA hasn't been built.
 */
export function materializeDashboard(version: string): string {
  const packaged = findPackagedAssets();
  if (!packaged) {
    throw new Error(
      'Dashboard assets not found. Build them with `npm run build:dashboard` ' +
        '(or reinstall the published package).',
    );
  }
  const target = join(vorHome(), 'dashboard', version);
  syncDashboardAssets(packaged, target);
  return target;
}

/** Serve a file from `rootDir`, falling back to index.html for SPA routes. */
export function serveStatic(
  res: ServerResponse,
  rootDir: string,
  urlPath: string,
  req?: IncomingMessage,
): void {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(urlPath);
  } catch {
    decodedPath = '/';
  }
  const hasNullByte = decodedPath.includes('\0');
  const rel =
    hasNullByte || decodedPath === '/' || decodedPath === ''
      ? 'index.html'
      : decodedPath.replace(/^\/+/, '');
  try {
    // The asset and SPA fallback must share a canonical root. If it cannot be
    // resolved, fail closed instead of comparing lexical paths (#5068878364).
    const root = resolve(rootDir);
    const realRoot = realpathSync(root);
    const confinedFile = (candidate: string): string | undefined => {
      try {
        const path = resolve(root, candidate);
        if (!path.startsWith(root + sep)) return undefined;
        const realPath = realpathSync(path);
        if (!realPath.startsWith(realRoot + sep) || !statSync(realPath).isFile()) {
          return undefined;
        }
        return realPath;
      } catch {
        return undefined;
      }
    };

    const filePath =
      (!hasNullByte ? confinedFile(rel) : undefined) ?? confinedFile('index.html');
    if (!filePath) throw new Error('No confined static asset or SPA index');
    const data = readFileSync(filePath);
    const contentType = contentTypeFor(filePath);
    const baseHeaders = contentType.startsWith('text/html')
      ? DASHBOARD_HTML_SECURITY_HEADERS
      : DASHBOARD_ASSET_SECURITY_HEADERS;
    const headers = buildSecurityHeaders(baseHeaders, req);
    res.writeHead(200, { ...headers, 'Content-Type': contentType });
    res.end(data);
  } catch {
    const headers = buildSecurityHeaders(DASHBOARD_ASSET_SECURITY_HEADERS, req);
    res.writeHead(404, { ...headers, 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}
