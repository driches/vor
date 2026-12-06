/**
 * Zero-dependency, comment-aware import extractor and workspace path resolver
 * across VOR's supported languages (TypeScript/JavaScript, Python, Go, Dart,
 * Rust, Java/Kotlin, C#).
 *
 * Line numbers are preserved exactly when stripping comments/docstrings so
 * deterministic findings anchor to the exact PR-added line.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { isTestFile, matchesGlob, normalizePath } from './glob.js';
import {
  parsePackageJsonInfo,
  parsePnpmWorkspacePatterns,
  parsePubspecInfo,
  parsePyprojectRoots,
  rebaseRepoRelativePath,
  resolveNodeWorkspaceSpecifier,
  resolvePackageHashImport,
  type PackageSubpathImports,
  type PubspecInfo,
  type WorkspaceNodePackage,
} from './workspaces.js';

export type ArchLanguage =
  | 'typescript'
  | 'javascript'
  | 'python'
  | 'go'
  | 'dart'
  | 'rust'
  | 'java'
  | 'kotlin'
  | 'csharp';

export interface ExtractedImport {
  /** Raw module/package/path specifier as written in source. */
  specifier: string;
  /** 1-based line number where the specifier appears. */
  line: number;
  /** Trimmed source line for diagnostics/evidence. */
  snippet: string;
  language: ArchLanguage;
  kindHint: 'relative' | 'package' | 'ambiguous';
  /** True for TS `import type`/`export type`/all-`type` named imports and Python `if TYPE_CHECKING:` blocks. */
  isTypeOnly?: boolean;
  /** True for JS/TS `export ... from` re-exports and Rust `pub use` re-exports. */
  isReExport?: boolean;
  /** True for Rust imports inside `#[cfg(test)]` inline modules or attributed items. */
  isTestOnly?: boolean;
  /** Imported symbols/submodules in Python `from X import a, b` statements. */
  importedNames?: Array<{ name: string; line: number }>;
  /** Enclosing inline `mod <name> { ... }` scopes for Rust imports (outer to inner). */
  rustModuleScope?: string[];
  /** Explicit `#[path = "..."]` attribute value on a Rust `mod <name>;` declaration. */
  rustModPath?: string;
  /** Enclosing inline `mod` `#[path = "..."]` attributes aligned with `rustModuleScope`. */
  rustInlineModPaths?: Array<string | undefined>;
}

export interface FileImportMeta {
  /** Package declaration for Java/Kotlin or namespace declaration for C#. */
  declaredPackage?: string;
}

/**
 * Parsed `tsconfig.json` resolution settings, with `baseUrl` and `paths` targets
 * rebased into repository-root-relative POSIX paths.
 */
export interface TsConfigPaths {
  baseUrl?: string;
  paths: Record<string, string[]>;
}

/**
 * Parsed Cargo manifest metadata relevant to resolving Rust crate targets.
 */
export interface CargoManifestInfo {
  /** True when the manifest declares `[package]` or explicit target tables (false for `[workspace]`-only roots). */
  isPackage: boolean;
  packageName?: string;
  /** Explicit `[lib] name = "..."` override when declared in `Cargo.toml`. */
  libName?: string;
  /** True when a `[lib]` table is explicitly present in `Cargo.toml`. */
  hasLibTable: boolean;
  /** Default `true`; respects `[package] autolib = false` in Cargo edition 2018+. */
  autolib: boolean;
  /** Explicit `[lib]`/`[[bin]]`/`[[example]]`/`[[test]]`/`[[bench]]` `path` entries rebased to repo-relative POSIX paths. */
  explicitTargets: Array<{
    rootFile: string;
    dir: string;
    kind: 'lib' | 'bin' | 'example' | 'test' | 'bench';
  }>;
  /** Explicit target tables declaring `name` without `path` (used even when `auto* = false`). */
  namedTargets: Array<{
    kind: 'bin' | 'example' | 'test' | 'bench';
    name: string;
  }>;
  hasExplicitLibPath: boolean;
  autobins: boolean;
  autoexamples: boolean;
  autotests: boolean;
  autobenches: boolean;
  /** `[workspace] members` patterns rebased/relative to `manifestDir`. */
  workspaceMembers?: string[];
  /** `[workspace] exclude` patterns relative to `manifestDir`. */
  workspaceExclude?: string[];
  /** Local `[dependencies]` entries declaring `path = "..."`. */
  pathDeps?: Array<{ crateName: string; depDir: string }>;
}

export interface GoReplaceEntry {
  modulePath: string;
  dir: string;
}

export interface GoWorkInfo {
  useDirs: string[];
  replaces: GoReplaceEntry[];
}

export interface WorkspaceResolveContext {
  workspaceDir?: string;
  knownFiles?: ReadonlySet<string>;
  /** Additional PR-added/modified repo files to treat as present alongside `knownFiles`/`workspaceDir`. */
  extraFiles?: ReadonlySet<string>;
  /** Optional map of C# declared namespace -> repo file path or shared directory prefix. */
  csharpNamespaces?: ReadonlyMap<string, string>;
  /** Optional map of Kotlin FQN symbol -> repo-relative declaring `.kt`/`.kts` file path. */
  kotlinSymbols?: ReadonlyMap<string, string>;
  tsconfig?: TsConfigPaths;
  /**
   * Optional per-directory `tsconfig.json` cache (keyed by normalized POSIX dir, `''` for repo root).
   * `null` means `tsconfig.json` is confirmed absent in that directory (for example deleted at PR
   * HEAD), skipping local disk fallback while continuing the upward walk to ancestor configs.
   */
  tsconfigsByDir?: ReadonlyMap<string, TsConfigPaths | null>;
  goModule?: string;
  /**
   * Optional per-directory `go.mod` module cache (keyed by normalized POSIX dir, `''` for root).
   * `null` means `go.mod` is confirmed absent in that directory; `''` means `go.mod` exists without
   * a parseable module declaration and acts as a boundary.
   */
  goModulesByDir?: ReadonlyMap<string, string | null>;
  /**
   * Optional per-directory local `go.mod` `replace` entries (keyed by `go.mod` dir).
   */
  goModReplacesByDir?: ReadonlyMap<string, readonly GoReplaceEntry[]>;
  /**
   * Optional per-directory `go.work` cache (keyed by normalized POSIX dir, `''` for root).
   * `null` means `go.work` is confirmed absent in that directory at PR HEAD.
   */
  goWorksByDir?: ReadonlyMap<string, GoWorkInfo | null>;
  dartPackage?: string;
  /**
   * Optional per-directory `pubspec.yaml` package name cache (keyed by normalized POSIX dir, `''`
   * for root). `null` means absent; `''` means present without a parseable `name` boundary.
   */
  dartPackagesByDir?: ReadonlyMap<string, string | null>;
  /**
   * Optional per-directory `Cargo.toml` cache (keyed by normalized POSIX dir, `''` for root).
   * `null` means `Cargo.toml` is confirmed absent at that directory (e.g. deleted at PR HEAD).
   */
  cargoManifestsByDir?: ReadonlyMap<string, CargoManifestInfo | null>;
  /** Monorepo JS/TS workspace packages mapped by package name (`@acme/infra` -> package metadata). */
  nodeWorkspacePackages?: ReadonlyMap<string, WorkspaceNodePackage>;
  /** Optional per-directory `package.json` `#imports` cache (keyed by POSIX dir). */
  packageImportsByDir?: ReadonlyMap<string, PackageSubpathImports | null>;
  /** Cargo workspace / path-dependency crate map (normalized crate name -> dir + rootFile). */
  cargoWorkspaceCrates?: ReadonlyMap<string, { dir: string; rootFile: string }>;
  /** Dart workspace / path-dependency package map (package name -> package dir). */
  dartWorkspacePackages?: ReadonlyMap<string, string>;
  /** Optional per-directory full `pubspec.yaml` metadata (used for per-package `path:` deps). */
  dartPubspecsByDir?: ReadonlyMap<string, PubspecInfo | null>;
  /** Additional repo-relative Python module search roots discovered from `pyproject.toml` or monorepo layout. */
  pythonRoots?: readonly string[];
  /** Declared external npm package names from workspace `package.json` manifests (used to skip `baseUrl` probes). */
  declaredNpmPackages?: ReadonlySet<string>;
}

export interface ResolvedImport {
  specifier: string;
  line: number;
  snippet: string;
  language: ArchLanguage;
  /** Repo-relative path when resolved to an internal file/module/directory; undefined for external packages. */
  resolvedPath?: string;
  /** Normalized external package/module identifier when external; undefined for internal imports. */
  packageName?: string;
  /** True for TS type-only imports/re-exports and Python `TYPE_CHECKING` imports. */
  isTypeOnly?: boolean;
  /** True for JS/TS `export ... from` and Rust `pub use` barrel re-exports. */
  isReExport?: boolean;
  /** True for Rust imports gated behind `#[cfg(test)]`. */
  isTestOnly?: boolean;
}

const EXT_TO_LANG: Record<string, ArchLanguage> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  go: 'go',
  dart: 'dart',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  cs: 'csharp',
};

export function detectArchLanguage(filePath: string): ArchLanguage | null {
  const norm = normalizePath(filePath);
  const name = norm.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot === -1) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  return EXT_TO_LANG[ext] ?? null;
}

export interface StringSpan {
  start: number;
  end: number;
}

export interface CLikeScanOptions {
  /** Treat JS/TS `` `...${...}...` `` interpolations as code rather than string content. */
  templateInterpolation?: boolean;
  /** Skip `/` regex literals in JS/TS so embedded `import`/`require` text is ignored. */
  regexLiterals?: boolean;
  /** Skip JSX element text (while still scanning `{expr}` blocks) in `.jsx`/`.tsx` files. */
  jsx?: boolean;
  /** Treat `` `...` `` as raw strings without backslash escapes (Go). */
  rawBackticks?: boolean;
  /** Recognize `"""..."""` (and `'''...'''`) multi-line strings (Dart, Java, Kotlin, C#). */
  tripleQuotes?: boolean;
  /** Treat `"""..."""` as raw strings without `\` escapes (Kotlin, C# 11). */
  rawTripleQuotes?: boolean;
  /** Allow 4+ consecutive `"` delimiters for C# 11 variable-width raw string literals. */
  variableRawTripleQuotes?: boolean;
  /** Recognize Dart raw strings `r"..."`, `r'...'`, `r"""..."""`, `r'''...'''`. */
  dartRawStrings?: boolean;
  /** Distinguish Rust `'a` lifetimes from `'x'` / `'\n'` char literals. */
  rustLifetimes?: boolean;
  /** Recognize Rust raw strings `r"..."` / `r#"..."#`. */
  rustRawStrings?: boolean;
  /** Track nested block-comment depth (Rust, Kotlin, Dart). */
  nestedBlockComments?: boolean;
  /** Recognize C# verbatim strings `@"..."`, `$@"..."`, `@$"..."` (literal backslashes, doubled `""` escapes). */
  csharpVerbatimStrings?: boolean;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function findRustCharLiteralEnd(chars: readonly string[], openQuote: number): number {
  const n = chars.length;
  const next = chars[openQuote + 1];
  if (next === undefined || next === '\n' || next === '\r' || next === "'") return -1;
  if (next !== '\\') {
    return chars[openQuote + 2] === "'" ? openQuote + 2 : -1;
  }
  let j = openQuote + 1;
  const limit = Math.min(n, openQuote + 15);
  while (j < limit) {
    const ch = chars[j]!;
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === "'") return j;
    if (/\s/.test(ch)) return -1;
    j += 1;
  }
  return -1;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'instanceof',
  'of',
  'new',
  'else',
  'do',
  'export',
  'default',
]);

const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function findJsRegexLiteralEnd(chars: readonly string[], start: number): number {
  const n = chars.length;
  let inCharClass = false;
  let j = start + 1;
  while (j < n) {
    const ch = chars[j]!;
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') {
      if (j + 1 >= n || chars[j + 1] === '\n' || chars[j + 1] === '\r') return -1;
      j += 2;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      j += 1;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      j += 1;
      continue;
    }
    if (ch === '/' && !inCharClass) {
      return j;
    }
    j += 1;
  }
  return -1;
}

type CodeFrame =
  | {
      kind: 'template';
      braceDepth: number;
      baseJsxDepth: number;
      resumeJsxMode: 'none' | 'open_tag';
    }
  | {
      kind: 'jsx_child_expr' | 'jsx_attr_expr';
      braceDepth: number;
      baseJsxDepth: number;
    };

function isJsxOpeningStart(chars: readonly string[], start: number): boolean {
  const n = chars.length;
  if (chars[start + 1] === '>') return true; // JSX fragment <>
  const first = chars[start + 1];
  if (first === undefined || !/[A-Za-z_$]/.test(first)) return false;

  let j = start + 2;
  while (j < n && /[A-Za-z0-9_$.:-]/.test(chars[j]!)) j += 1;
  const tagName = chars.slice(start + 1, j).join('');

  // Optional TypeScript type arguments on a JSX component: `<List<Item> ...>`
  if (chars[j] === '<') {
    let angle = 1;
    j += 1;
    while (j < n && angle > 0) {
      const c = chars[j]!;
      if (c === '\n' || c === '\r' || c === ';') return false;
      if (c === '<') angle += 1;
      else if (c === '>') angle -= 1;
      j += 1;
    }
    if (angle !== 0) return false;
  }

  const next = chars[j];
  if (next === '>' || (next === '/' && chars[j + 1] === '>')) return true;
  if (next === undefined || !/[ \t\n\r]/.test(next)) return false;

  let k = j + 1;
  while (k < n && /[ \t\n\r]/.test(chars[k]!)) k += 1;
  const ch = chars[k];
  if (ch === '>' || (ch === '/' && chars[k + 1] === '>') || ch === '{') return true;
  // Distinguish TS generic lambdas (`<T,>`, `<const T,>`, `<T = U>`, `<T extends U>`) from JSX tags.
  if (tagName === 'const' || ch === ',' || ch === '=') return false;
  if (ch !== undefined && /[A-Za-z_$]/.test(ch)) {
    let wordEnd = k + 1;
    while (wordEnd < n && isIdentChar(chars[wordEnd])) wordEnd += 1;
    const nextWord = chars.slice(k, wordEnd).join('');
    if (nextWord === 'extends') return false;
    return true;
  }
  return false;
}

type ActiveString =
  | { kind: 'quote'; quote: "'" | '"' | '`'; spanStart: number }
  | { kind: 'raw_quote'; quote: "'" | '"'; spanStart: number }
  | { kind: 'raw_backtick'; spanStart: number }
  | { kind: 'triple'; quote: '"' | "'"; quoteCount: number; raw: boolean; spanStart: number }
  | { kind: 'rust_raw'; hashes: number; spanStart: number }
  | { kind: 'csharp_verbatim'; spanStart: number };

/**
 * Strip `//` line comments and `/* ... *\/` block comments (preserving `\n` so
 * line numbers never shift) and record sorted `[start, end]` spans of string
 * literals so regex-based import extraction skips example/template strings.
 */
export function scanCLikeSource(
  src: string,
  opts: CLikeScanOptions = {},
): { cleaned: string; stringSpans: StringSpan[] } {
  const chars = src.split('');
  const n = chars.length;
  const stringSpans: StringSpan[] = [];
  const codeFrames: CodeFrame[] = [];
  let jsxMode: 'none' | 'open_tag' | 'children' = 'none';
  let jsxDepth = 0;
  let jsxTextStart = -1;
  const currentBaseJsxDepth = (): number =>
    codeFrames.length > 0 ? codeFrames[codeFrames.length - 1]!.baseJsxDepth : 0;

  let active: ActiveString | null = null;
  let lastToken: 'expr_start' | 'expr_end' | 'control_kw' | 'dot' | 'close_brace' = 'expr_start';
  const parenStack: boolean[] = [];
  let i = 0;

  while (i < n) {
    const ch = chars[i]!;

    if (active !== null) {
      if (active.kind === 'raw_backtick') {
        if (ch === '`') {
          stringSpans.push({ start: active.spanStart, end: i });
          active = null;
          lastToken = 'expr_end';
        }
        i += 1;
        continue;
      }

      if (active.kind === 'rust_raw') {
        if (ch === '"') {
          let matchedHashes = 0;
          while (matchedHashes < active.hashes && chars[i + 1 + matchedHashes] === '#') {
            matchedHashes += 1;
          }
          if (matchedHashes === active.hashes) {
            const end = i + active.hashes;
            stringSpans.push({ start: active.spanStart, end });
            active = null;
            lastToken = 'expr_end';
            i = end + 1;
            continue;
          }
        }
        i += 1;
        continue;
      }

      if (active.kind === 'csharp_verbatim') {
        if (ch === '"') {
          if (chars[i + 1] === '"') {
            i += 2;
            continue;
          }
          stringSpans.push({ start: active.spanStart, end: i });
          active = null;
          lastToken = 'expr_end';
        }
        i += 1;
        continue;
      }

      if (active.kind === 'raw_quote') {
        if (ch === active.quote || ch === '\n') {
          stringSpans.push({ start: active.spanStart, end: i });
          active = null;
          lastToken = 'expr_end';
        }
        i += 1;
        continue;
      }

      if (active.kind === 'triple') {
        if (!active.raw && ch === '\\') {
          i += chars[i + 1] === '\r' && chars[i + 2] === '\n' ? 3 : 2;
          continue;
        }
        if (ch === active.quote) {
          let run = 1;
          while (chars[i + run] === active.quote) run += 1;
          if (run >= active.quoteCount) {
            const end = i + run - 1;
            stringSpans.push({ start: active.spanStart, end });
            active = null;
            lastToken = 'expr_end';
            i = end + 1;
            continue;
          }
          i += run;
          continue;
        }
        i += 1;
        continue;
      }

      // active.kind === 'quote'
      if (ch === '\\') {
        i += chars[i + 1] === '\r' && chars[i + 2] === '\n' ? 3 : 2;
        continue;
      }
      if (
        opts.templateInterpolation &&
        active.quote === '`' &&
        ch === '$' &&
        chars[i + 1] === '{'
      ) {
        stringSpans.push({ start: active.spanStart, end: i + 1 });
        codeFrames.push({
          kind: 'template',
          braceDepth: 0,
          baseJsxDepth: jsxDepth,
          resumeJsxMode: jsxMode === 'open_tag' ? 'open_tag' : 'none',
        });
        jsxMode = 'none';
        active = null;
        lastToken = 'expr_start';
        i += 2;
        continue;
      }
      if (ch === active.quote) {
        stringSpans.push({ start: active.spanStart, end: i });
        active = null;
        lastToken = 'expr_end';
        i += 1;
        continue;
      }
      // Single- and double-quoted strings do not span raw newlines; closing on
      // newline prevents an odd quote (e.g. inside a JS regex literal) from
      // swallowing the rest of the file.
      if (active.quote !== '`' && ch === '\n') {
        stringSpans.push({ start: active.spanStart, end: i });
        active = null;
        lastToken = 'expr_end';
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    // JSX children text runs before quotes/comments so apostrophes or slashes
    // in rendered prose never open strings or comments.
    if (jsxMode === 'children') {
      if (ch === '{') {
        if (jsxTextStart >= 0 && i > jsxTextStart + 1) {
          stringSpans.push({ start: jsxTextStart, end: i });
        }
        codeFrames.push({ kind: 'jsx_child_expr', braceDepth: 0, baseJsxDepth: jsxDepth });
        jsxMode = 'none';
        jsxTextStart = -1;
        lastToken = 'expr_start';
        i += 1;
        continue;
      }
      if (ch === '<' && chars[i + 1] === '/') {
        if (jsxTextStart >= 0 && i > jsxTextStart + 1) {
          stringSpans.push({ start: jsxTextStart, end: i });
        }
        const closeGt = chars.indexOf('>', i + 2);
        if (closeGt === -1) {
          jsxTextStart = -1;
          jsxMode = 'none';
          break;
        }
        jsxDepth = Math.max(0, jsxDepth - 1);
        if (jsxDepth > currentBaseJsxDepth()) {
          jsxMode = 'children';
          jsxTextStart = closeGt;
        } else {
          jsxMode = 'none';
          jsxTextStart = -1;
          lastToken = 'expr_end';
        }
        i = closeGt + 1;
        continue;
      }
      if (ch === '<' && isJsxOpeningStart(chars, i)) {
        if (jsxTextStart >= 0 && i > jsxTextStart + 1) {
          stringSpans.push({ start: jsxTextStart, end: i });
        }
        if (chars[i + 1] === '>') {
          jsxDepth += 1;
          jsxTextStart = i + 1;
          i += 2;
          continue;
        }
        jsxDepth += 1;
        jsxMode = 'open_tag';
        jsxTextStart = -1;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    // Outside strings and JSX children: handle comments first.
    if (ch === '/' && chars[i + 1] === '/') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < n && chars[i] !== '\n') {
        chars[i] = ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && chars[i + 1] === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      let commentDepth = 1;
      while (i < n && commentDepth > 0) {
        if (opts.nestedBlockComments && chars[i] === '/' && chars[i + 1] === '*') {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          commentDepth += 1;
          i += 2;
          continue;
        }
        if (chars[i] === '*' && chars[i + 1] === '/') {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          commentDepth -= 1;
          i += 2;
          continue;
        }
        if (chars[i] === '\n') {
          if (lastToken === 'close_brace') lastToken = 'expr_start';
        } else {
          chars[i] = ' ';
        }
        i += 1;
      }
      continue;
    }

    // Rust raw strings: `r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`.
    if (
      opts.rustRawStrings &&
      ch === 'r' &&
      (!isIdentChar(chars[i - 1]) ||
        ((chars[i - 1] === 'b' || chars[i - 1] === 'c') && !isIdentChar(chars[i - 2])))
    ) {
      let hashes = 0;
      while (chars[i + 1 + hashes] === '#') hashes += 1;
      if (chars[i + 1 + hashes] === '"') {
        const quotePos = i + 1 + hashes;
        active = { kind: 'rust_raw', hashes, spanStart: quotePos };
        i = quotePos + 1;
        continue;
      }
    }

    // C# verbatim strings: `@"..."`, `$@"..."`, `@$"..."` (check before tripleQuotes so `@"""...` is verbatim).
    if (opts.csharpVerbatimStrings && ch === '@') {
      if (chars[i + 1] === '"') {
        active = { kind: 'csharp_verbatim', spanStart: i + 1 };
        i += 2;
        continue;
      }
      if (chars[i + 1] === '$' && chars[i + 2] === '"') {
        active = { kind: 'csharp_verbatim', spanStart: i + 2 };
        i += 3;
        continue;
      }
    }

    if (
      opts.dartRawStrings &&
      ch === 'r' &&
      !isIdentChar(chars[i - 1]) &&
      (chars[i + 1] === '"' || chars[i + 1] === "'")
    ) {
      const q = chars[i + 1] as '"' | "'";
      if (chars[i + 2] === q && chars[i + 3] === q) {
        active = { kind: 'triple', quote: q, quoteCount: 3, raw: true, spanStart: i };
        i += 4;
      } else {
        active = { kind: 'raw_quote', quote: q, spanStart: i };
        i += 2;
      }
      continue;
    }

    if (
      opts.tripleQuotes &&
      (ch === '"' || ch === "'") &&
      chars[i + 1] === ch &&
      chars[i + 2] === ch
    ) {
      let quoteCount = 3;
      const isRaw = ch === '"' && Boolean(opts.rawTripleQuotes);
      // Kotlin raw strings always use fixed 3-quote delimiters (`"""`), whereas C# 11
      // raw string literals allow 4+ quotes (`""""...""""`). Only consume extra quotes
      // when `variableRawTripleQuotes` is enabled so `""""""` in Kotlin stays an empty string;
      // addressing #4819154783 (review).
      if (isRaw && opts.variableRawTripleQuotes) {
        while (chars[i + quoteCount] === '"') quoteCount += 1;
      }
      active = { kind: 'triple', quote: ch, quoteCount, raw: isRaw, spanStart: i };
      i += quoteCount;
      continue;
    }

    if (ch === "'" && opts.rustLifetimes) {
      const charEnd = findRustCharLiteralEnd(chars, i);
      if (charEnd !== -1) {
        stringSpans.push({ start: i, end: charEnd });
        i = charEnd + 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === '`') {
      active = opts.rawBackticks
        ? { kind: 'raw_backtick', spanStart: i }
        : { kind: 'quote', quote: '`', spanStart: i };
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      active = { kind: 'quote', quote: ch, spanStart: i };
      i += 1;
      continue;
    }

    if (jsxMode === 'open_tag') {
      if (ch === '{') {
        codeFrames.push({ kind: 'jsx_attr_expr', braceDepth: 0, baseJsxDepth: jsxDepth });
        jsxMode = 'none';
        lastToken = 'expr_start';
        i += 1;
        continue;
      }
      if (ch === '/' && chars[i + 1] === '>') {
        jsxDepth = Math.max(0, jsxDepth - 1);
        if (jsxDepth > currentBaseJsxDepth()) {
          jsxMode = 'children';
          jsxTextStart = i + 1;
        } else {
          jsxMode = 'none';
          jsxTextStart = -1;
          lastToken = 'expr_end';
        }
        i += 2;
        continue;
      }
      if (ch === '>') {
        jsxMode = 'children';
        jsxTextStart = i;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    // Track JS/TS `${ ... }` and JSX `{ ... }` interpolation braces.
    if ((opts.templateInterpolation || opts.jsx) && codeFrames.length > 0) {
      if (ch === '{') {
        codeFrames[codeFrames.length - 1]!.braceDepth += 1;
        lastToken = 'expr_start';
        i += 1;
        continue;
      }
      if (ch === '}') {
        const top = codeFrames[codeFrames.length - 1]!;
        if (top.braceDepth === 0) {
          codeFrames.pop();
          if (top.kind === 'template') {
            jsxMode = top.resumeJsxMode;
            active = { kind: 'quote', quote: '`', spanStart: i };
          } else if (top.kind === 'jsx_child_expr') {
            jsxMode = 'children';
            jsxTextStart = i;
          } else {
            jsxMode = 'open_tag';
          }
        } else {
          top.braceDepth -= 1;
          lastToken = 'close_brace';
        }
        i += 1;
        continue;
      }
    }

    if (opts.jsx && ch === '<' && lastToken === 'expr_start' && isJsxOpeningStart(chars, i)) {
      if (chars[i + 1] === '>') {
        jsxDepth += 1;
        jsxMode = 'children';
        jsxTextStart = i + 1;
        i += 2;
        continue;
      }
      jsxDepth += 1;
      jsxMode = 'open_tag';
      i += 1;
      continue;
    }

    if (opts.regexLiterals) {
      if (ch === '\n') {
        if (lastToken === 'close_brace') lastToken = 'expr_start';
        i += 1;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
        i += 1;
        continue;
      }
      if (ch === '<' && chars[i + 1] === '/') {
        lastToken = 'expr_end';
        i += 2;
        continue;
      }
      if (ch === '/') {
        if (lastToken === 'expr_start') {
          const regexEnd = findJsRegexLiteralEnd(chars, i);
          if (regexEnd !== -1) {
            stringSpans.push({ start: i, end: regexEnd });
            i = regexEnd + 1;
            while (i < n && /[A-Za-z]/.test(chars[i]!)) i += 1;
            lastToken = 'expr_end';
            continue;
          }
        }
        lastToken = 'expr_start';
        i += 1;
        continue;
      }
      if ((ch === '+' || ch === '-') && chars[i + 1] === ch) {
        lastToken = 'expr_end';
        i += 2;
        continue;
      }
      if (ch === '(') {
        parenStack.push(lastToken === 'control_kw');
        lastToken = 'expr_start';
        i += 1;
        continue;
      }
      if (ch === ')') {
        lastToken = (parenStack.pop() ?? false) ? 'expr_start' : 'expr_end';
        i += 1;
        continue;
      }
      if (ch === ']') {
        lastToken = 'expr_end';
        i += 1;
        continue;
      }
      if (ch === '{') {
        lastToken = 'expr_start';
        i += 1;
        continue;
      }
      if (ch === '}') {
        lastToken = 'close_brace';
        i += 1;
        continue;
      }
      if (ch === '.') {
        lastToken = 'dot';
        i += 1;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let wordEnd = i + 1;
        while (wordEnd < n && isIdentChar(chars[wordEnd])) wordEnd += 1;
        const word = chars.slice(i, wordEnd).join('');
        if (lastToken === 'dot') {
          lastToken = 'expr_end';
        } else if (CONTROL_PAREN_KEYWORDS.has(word)) {
          lastToken = 'control_kw';
        } else if (REGEX_PREFIX_KEYWORDS.has(word)) {
          lastToken = 'expr_start';
        } else {
          lastToken = 'expr_end';
        }
        i = wordEnd;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        lastToken = 'expr_end';
        i += 1;
        continue;
      }
      if (',;:?=!&|^~+-*%<>['.includes(ch)) {
        lastToken = 'expr_start';
        i += 1;
        continue;
      }
    }

    i += 1;
  }

  if (active !== null) {
    stringSpans.push({ start: active.spanStart, end: n });
  }

  return { cleaned: chars.join(''), stringSpans };
}

/** Binary search returning the enclosing string/regex literal span for `offset`, if any. */
function findEnclosingStringSpan(
  offset: number,
  spans: readonly StringSpan[],
): StringSpan | undefined {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = spans[mid]!;
    if (offset <= span.start) {
      hi = mid - 1;
    } else if (offset >= span.end) {
      lo = mid + 1;
    } else {
      return span;
    }
  }
  return undefined;
}

/** Binary search checking whether `offset` falls strictly inside a string literal. */
function isInsideStringSpan(offset: number, spans: readonly StringSpan[]): boolean {
  return findEnclosingStringSpan(offset, spans) !== undefined;
}

/**
 * Iterate regex matches outside `stringSpans`, advancing past any enclosing
 * string/regex literal when a match starts inside one so a discarded match
 * cannot consume real statements on the same or following lines.
 */
function* matchAllOutsideStrings(
  text: string,
  re: RegExp,
  stringSpans: readonly StringSpan[],
  anchorOffset: (m: RegExpExecArray) => number = (m) => m.index,
): Generator<RegExpExecArray> {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const rx = new RegExp(re.source, flags);
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text)) !== null) {
    const span = findEnclosingStringSpan(anchorOffset(m), stringSpans);
    if (span) {
      const next = Math.max(m.index + 1, span.end);
      if (next >= text.length) break;
      rx.lastIndex = next;
      continue;
    }
    yield m;
    if (m[0].length === 0) {
      if (rx.lastIndex >= text.length) break;
      rx.lastIndex += 1;
    }
  }
}

/**
 * Strip `//` line comments and `/* ... *\/` block comments while preserving
 * string literals and replacing comment characters with spaces (keeping `\n`
 * intact so 1-based line numbers never shift).
 */
export function stripCLikeComments(src: string): string {
  return scanCLikeSource(src).cleaned;
}

function scanPythonSource(src: string): { cleaned: string; stringSpans: StringSpan[] } {
  const chars = src.split('');
  const n = chars.length;
  const stringSpans: StringSpan[] = [];
  let i = 0;
  let quote: "'" | '"' | null = null;
  let quoteStart = -1;

  while (i < n) {
    const ch = chars[i]!;
    if (quote !== null) {
      if (ch === '\\') {
        if (chars[i + 1] === '\r' && chars[i + 2] === '\n') {
          i += 3;
          continue;
        }
        i += 2;
        continue;
      }
      if (ch === quote || ch === '\n') {
        stringSpans.push({ start: quoteStart, end: i });
        quote = null;
        quoteStart = -1;
      }
      i += 1;
      continue;
    }

    if ((ch === '"' || ch === "'") && chars[i + 1] === ch && chars[i + 2] === ch) {
      const delim = ch;
      chars[i] = ' ';
      chars[i + 1] = ' ';
      chars[i + 2] = ' ';
      i += 3;
      while (i < n) {
        if (chars[i] === '\\') {
          if (chars[i] !== '\n') chars[i] = ' ';
          if (i + 1 < n && chars[i + 1] !== '\n') chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (chars[i] === delim && chars[i + 1] === delim && chars[i + 2] === delim) {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          chars[i + 2] = ' ';
          i += 3;
          break;
        }
        if (chars[i] !== '\n') chars[i] = ' ';
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      quoteStart = i;
      i += 1;
      continue;
    }

    if (ch === '#') {
      while (i < n && chars[i] !== '\n') {
        chars[i] = ' ';
        i += 1;
      }
      continue;
    }

    i += 1;
  }

  if (quote !== null && quoteStart >= 0) {
    stringSpans.push({ start: quoteStart, end: n });
  }

  return { cleaned: chars.join(''), stringSpans };
}

/**
 * Strip Python `#` comments and triple-quoted string literals/docstrings while
 * preserving exact line numbers and single-line quoted strings.
 */
export function stripPythonCommentsAndDocstrings(src: string): string {
  return scanPythonSource(src).cleaned;
}

function buildLineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineAtOffset(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function makeSnippet(lines: readonly string[], line: number): string {
  const raw = lines[line - 1] ?? '';
  const trimmed = raw.trim();
  return trimmed.length <= 140 ? trimmed : `${trimmed.slice(0, 137)}...`;
}

function dedupExtracted(items: ExtractedImport[]): ExtractedImport[] {
  const seen = new Map<string, ExtractedImport>();
  const out: ExtractedImport[] = [];
  for (const item of items) {
    const scopeKey = item.rustModuleScope?.length ? `:${item.rustModuleScope.join('/')}` : '';
    const pathKey = item.rustModPath ? `:${item.rustModPath}` : '';
    const key = `${item.line}:${item.specifier}${scopeKey}${pathKey}`;
    const existing = seen.get(key);
    if (existing) {
      // Conservative merge on same-line duplicates: any runtime or non-test import
      // takes precedence over type-only / #[cfg(test)], while any re-export propagates.
      if (!item.isTypeOnly) delete existing.isTypeOnly;
      if (!item.isTestOnly) delete existing.isTestOnly;
      if (item.isReExport) existing.isReExport = true;
      continue;
    }
    const copy: ExtractedImport = { ...item };
    seen.set(key, copy);
    out.push(copy);
  }
  return out;
}

function isMemberOrPrefixedCall(cleaned: string, idx: number): boolean {
  if (idx > 0 && cleaned[idx - 1] === '$') return true;
  let j = idx - 1;
  while (j >= 0 && /\s/.test(cleaned[j]!)) j -= 1;
  if (j < 0) return false;
  if (cleaned[j] === '#') return true;
  if (cleaned[j] === '.') {
    // Allow spread expressions (`...require('./mod')`) while skipping `obj.foo` / `obj?.foo`.
    return !(j >= 2 && cleaned[j - 1] === '.' && cleaned[j - 2] === '.');
  }
  return false;
}

function extractJsTsImports(
  content: string,
  language: 'typescript' | 'javascript',
  jsx = false,
): ExtractedImport[] {
  const { cleaned, stringSpans } = scanCLikeSource(content, {
    templateInterpolation: true,
    regexLiterals: true,
    jsx,
  });
  const starts = buildLineStarts(cleaned);
  const rawLines = content.split('\n');
  const out: ExtractedImport[] = [];

  const pushMatch = (
    spec: string,
    offset: number,
    flags: { isTypeOnly?: boolean; isReExport?: boolean } = {},
  ): void => {
    const line = lineAtOffset(starts, offset);
    out.push({
      specifier: spec,
      line,
      snippet: makeSnippet(rawLines, line),
      language,
      kindHint: spec.startsWith('./') || spec.startsWith('../') ? 'relative' : 'ambiguous',
      ...(flags.isTypeOnly ? { isTypeOnly: true } : {}),
      ...(flags.isReExport ? { isReExport: true } : {}),
    });
  };

  // Static ES import/export ... from 'spec' (supporting whitespace-free forms like `import{x}from'./a'` and `export*from'./a'`)
  const esFrom =
    /\b(?:import|export)(?:\s+type)?(?:\s*\*(?:\s*as\s+[A-Za-z_$][\w$]*\s+)?\s*from|\s*\{[^}]*\}\s*from|\s+[A-Za-z_$][\w$]*(?:\s*,\s*(?:\{[^}]*\}\s*|\*\s*as\s+[A-Za-z_$][\w$]*\s+)|\s+)from)\s*(['"])([^'"]+)\1/g;
  for (const m of matchAllOutsideStrings(cleaned, esFrom, stringSpans)) {
    const idx = m.index;
    const spec = m[2]!;
    const specOffset = idx + m[0].lastIndexOf(spec);
    const isReExport = /^export\b/.test(m[0]);
    let isTypeOnly = /^(?:import|export)\s+type\b/.test(m[0]);
    if (!isTypeOnly) {
      const braceOnly = /^(?:import|export)\s*\{([^}]*)\}\s*from\b/.exec(m[0]);
      if (braceOnly) {
        const items = braceOnly[1]!
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (items.length > 0 && items.every((item) => /^type\s+[A-Za-z_$]/.test(item))) {
          isTypeOnly = true;
        }
      }
    }
    pushMatch(spec, specOffset, { isTypeOnly, isReExport });
  }

  // Side-effect import 'spec' (supporting `import'./a'`)
  const sideEffect = /\bimport\s*(['"])([^'"]+)\1/g;
  for (const m of matchAllOutsideStrings(cleaned, sideEffect, stringSpans)) {
    const idx = m.index;
    if (isMemberOrPrefixedCall(cleaned, idx)) continue;
    const spec = m[2]!;
    const specOffset = idx + m[0].lastIndexOf(spec);
    pushMatch(spec, specOffset);
  }

  // CommonJS require('spec') / require.resolve('spec') without template substitutions
  const req =
    /\brequire(?:\s*\.\s*resolve)?\s*\(\s*(?:(['"])([^'"\r\n]+)\1|`((?:[^`\\$\r\n]|\\[^\r\n]|\$(?!\{))+)`)\s*(?:,|\))/g;
  for (const m of matchAllOutsideStrings(cleaned, req, stringSpans)) {
    const idx = m.index;
    if (isMemberOrPrefixedCall(cleaned, idx)) continue;
    const spec = m[2] ?? m[3];
    if (!spec) continue;
    const specOffset = idx + m[0].lastIndexOf(spec);
    pushMatch(spec, specOffset);
  }

  // Dynamic import('spec') / import(`spec`) without template substitutions
  const dyn =
    /\bimport\s*\(\s*(?:(['"])([^'"\r\n]+)\1|`((?:[^`\\$\r\n]|\\[^\r\n]|\$(?!\{))+)`)\s*(?:,|\))/g;
  for (const m of matchAllOutsideStrings(cleaned, dyn, stringSpans)) {
    const idx = m.index;
    if (isMemberOrPrefixedCall(cleaned, idx)) continue;
    const spec = m[2] ?? m[3];
    if (!spec) continue;
    const specOffset = idx + m[0].lastIndexOf(spec);
    pushMatch(spec, specOffset);
  }

  return dedupExtracted(out);
}

function parsePythonImportNames(
  cleaned: string,
  clauseStart: number,
  clauseEnd: number,
  starts: readonly number[],
  allowDots = false,
): Array<{ name: string; line: number }> {
  const names: Array<{ name: string; line: number }> = [];
  let segStart = clauseStart;
  const specPattern = allowDots
    ? /^([A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*)(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?$/
    : /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?$/;
  const pushSegment = (rawStart: number, rawEnd: number): void => {
    // Replace backslash continuations with same-length spaces so character
    // offsets keep pointing at each imported name's physical line.
    const raw = cleaned
      .slice(rawStart, rawEnd)
      .replace(/\\\r?\n/g, (seq) => ' '.repeat(seq.length));
    const leadWs = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '*') return;
    const m = specPattern.exec(trimmed);
    if (!m?.[1]) return;
    const identOffset = rawStart + leadWs;
    const normalizedName = allowDots ? m[1].replace(/\s+/g, '') : m[1];
    names.push({ name: normalizedName, line: lineAtOffset(starts, identOffset) });
  };

  for (let i = clauseStart; i < clauseEnd; i++) {
    if (cleaned[i] === ',') {
      pushSegment(segStart, i);
      segStart = i + 1;
    }
  }
  pushSegment(segStart, clauseEnd);
  return names;
}

function findPythonImportClauseBounds(
  cleaned: string,
  afterImportOffset: number,
  allowParens = true,
): { start: number; end: number } {
  const n = cleaned.length;
  let pos = afterImportOffset;
  while (pos < n) {
    if (cleaned[pos] === ' ' || cleaned[pos] === '\t') {
      pos += 1;
    } else if (cleaned[pos] === '\\' && cleaned[pos + 1] === '\n') {
      pos += 2;
    } else if (cleaned[pos] === '\\' && cleaned[pos + 1] === '\r' && cleaned[pos + 2] === '\n') {
      pos += 3;
    } else {
      break;
    }
  }

  if (allowParens && cleaned[pos] === '(') {
    const close = cleaned.indexOf(')', pos + 1);
    return { start: pos + 1, end: close === -1 ? n : close };
  }

  let end = pos;
  while (end < n) {
    const ch = cleaned[end]!;
    if (ch === ';' || ch === '\n') break;
    if (ch === '\\') {
      if (cleaned[end + 1] === '\n') {
        end += 2;
        continue;
      }
      if (cleaned[end + 1] === '\r' && cleaned[end + 2] === '\n') {
        end += 3;
        continue;
      }
    }
    end += 1;
  }
  return { start: pos, end };
}

function measurePythonIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 4;
    else break;
  }
  return width;
}

function findPythonTypeCheckingSpans(cleaned: string): StringSpan[] {
  const spans: StringSpan[] = [];
  const headerRe = /^[ \t]*if\s+(?:[A-Za-z_][A-Za-z0-9_]*\s*\.\s*)?TYPE_CHECKING\s*:(.*)$/;
  let blockIndent: number | null = null;
  let blockStart = 0;
  let blockEnd = 0;
  let hasBody = false;

  let pos = 0;
  while (pos <= cleaned.length) {
    const nlIdx = cleaned.indexOf('\n', pos);
    const lineEnd = nlIdx === -1 ? cleaned.length : nlIdx;
    const line = cleaned.slice(pos, lineEnd);

    if (blockIndent !== null) {
      if (line.trim().length === 0) {
        blockEnd = lineEnd;
        pos = nlIdx === -1 ? cleaned.length + 1 : nlIdx + 1;
        continue;
      }
      if (measurePythonIndent(line) > blockIndent) {
        blockEnd = lineEnd;
        hasBody = true;
        pos = nlIdx === -1 ? cleaned.length + 1 : nlIdx + 1;
        continue;
      }
      if (hasBody) spans.push({ start: blockStart, end: blockEnd });
      blockIndent = null;
    }

    const m = headerRe.exec(line);
    if (m) {
      const trailing = m[1]!.trim();
      if (trailing.length > 0) {
        spans.push({ start: pos + line.indexOf(':') + 1, end: lineEnd });
      } else if (nlIdx !== -1) {
        blockIndent = measurePythonIndent(line);
        blockStart = nlIdx + 1;
        blockEnd = nlIdx + 1;
        hasBody = false;
      }
    }

    if (nlIdx === -1) break;
    pos = nlIdx + 1;
  }

  if (blockIndent !== null && hasBody) {
    spans.push({ start: blockStart, end: blockEnd });
  }
  return spans;
}

function extractPythonImports(content: string): ExtractedImport[] {
  const { cleaned, stringSpans } = scanPythonSource(content);
  const typeCheckingSpans = findPythonTypeCheckingSpans(cleaned);
  const starts = buildLineStarts(cleaned);
  const rawLines = content.split('\n');
  const out: ExtractedImport[] = [];
  const fromSpans: StringSpan[] = [];

  const fromRe =
    /(?:^[ \t]*|[;:][ \t]*)from(?:[ \t]|\\\r?\n)+(\.{1,}[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)(?:[ \t]|\\\r?\n)+import\b/gm;
  for (const m of matchAllOutsideStrings(
    cleaned,
    fromRe,
    stringSpans,
    (hit) => hit.index + hit[0].indexOf('from'),
  )) {
    const matchIdx = m.index;
    const fromKwRel = m[0].indexOf('from');
    const fromKwOffset = matchIdx + fromKwRel;
    const isTypeOnly = isInsideStringSpan(fromKwOffset, typeCheckingSpans);

    const spec = m[1]!;
    const specOffset = matchIdx + m[0].indexOf(spec, fromKwRel + 4);
    const baseLine = lineAtOffset(starts, specOffset);
    const clause = findPythonImportClauseBounds(cleaned, matchIdx + m[0].length, true);
    fromSpans.push({ start: fromKwOffset, end: clause.end });
    const importedNames = parsePythonImportNames(cleaned, clause.start, clause.end, starts, false);

    // Pure relative dots (`from .. import adapters, ports`) directly name sibling
    // modules/packages; expand each imported item into a relative specifier.
    if (/^\.+$/.test(spec) && importedNames.length > 0) {
      for (const item of importedNames) {
        const subSpec = `${spec}${item.name}`;
        out.push({
          specifier: subSpec,
          line: item.line,
          snippet: makeSnippet(rawLines, item.line),
          language: 'python',
          kindHint: 'relative',
          ...(isTypeOnly ? { isTypeOnly: true } : {}),
        });
      }
      continue;
    }

    out.push({
      specifier: spec,
      line: baseLine,
      snippet: makeSnippet(rawLines, baseLine),
      language: 'python',
      kindHint: spec.startsWith('.') ? 'relative' : 'ambiguous',
      ...(isTypeOnly ? { isTypeOnly: true } : {}),
      ...(importedNames.length > 0 ? { importedNames } : {}),
    });
  }

  const importRe = /(?:^[ \t]*|[;:][ \t]*)import(?=[ \t]|\\\r?\n)/gm;
  for (const m of matchAllOutsideStrings(
    cleaned,
    importRe,
    stringSpans,
    (hit) => hit.index + hit[0].indexOf('import'),
  )) {
    const matchIdx = m.index;
    const importKwOffset = matchIdx + m[0].indexOf('import');
    if (isInsideStringSpan(importKwOffset, fromSpans)) {
      continue;
    }
    const isTypeOnly = isInsideStringSpan(importKwOffset, typeCheckingSpans);
    const clause = findPythonImportClauseBounds(cleaned, importKwOffset + 'import'.length, false);
    const importedModules = parsePythonImportNames(cleaned, clause.start, clause.end, starts, true);
    for (const item of importedModules) {
      out.push({
        specifier: item.name,
        line: item.line,
        snippet: makeSnippet(rawLines, item.line),
        language: 'python',
        kindHint: 'ambiguous',
        ...(isTypeOnly ? { isTypeOnly: true } : {}),
      });
    }
  }

  const importlibRe =
    /\bimportlib\s*\.\s*import_module\s*\(\s*(['"])([A-Za-z0-9_.]+)\1(?:\s*,\s*(['"])([A-Za-z0-9_.]+)\3)?\s*\)/g;
  for (const m of matchAllOutsideStrings(cleaned, importlibRe, stringSpans)) {
    const idx = m.index;
    if (isMemberOrPrefixedCall(cleaned, idx)) continue;
    const isTypeOnly = isInsideStringSpan(idx, typeCheckingSpans);
    const rawMod = m[2]!;
    const pkgAnchor = m[4];
    let spec = rawMod;
    if (rawMod.startsWith('.') && pkgAnchor) {
      const dotsMatch = rawMod.match(/^(\.+)(.*)$/);
      const dots = dotsMatch?.[1]?.length ?? 1;
      const tail = dotsMatch?.[2] ?? '';
      const baseParts = pkgAnchor.split('.').filter(Boolean);
      const climb = Math.max(0, dots - 1);
      const kept =
        climb > 0 ? baseParts.slice(0, Math.max(0, baseParts.length - climb)) : baseParts;
      spec = tail ? [...kept, tail].filter(Boolean).join('.') : kept.join('.');
    }
    if (!spec) continue;
    const specOffset = idx + m[0].indexOf(rawMod);
    const line = lineAtOffset(starts, specOffset);
    out.push({
      specifier: spec,
      line,
      snippet: makeSnippet(rawLines, line),
      language: 'python',
      kindHint: spec.startsWith('.') ? 'relative' : 'ambiguous',
      ...(isTypeOnly ? { isTypeOnly: true } : {}),
    });
  }

  const dunderImportRe = /\b__import__\s*\(\s*(['"])([A-Za-z0-9_.]+)\1(?:\s*,[^)]*)?\)/g;
  for (const m of matchAllOutsideStrings(cleaned, dunderImportRe, stringSpans)) {
    const idx = m.index;
    if (isMemberOrPrefixedCall(cleaned, idx)) continue;
    const isTypeOnly = isInsideStringSpan(idx, typeCheckingSpans);
    const spec = m[2]!;
    const specOffset = idx + m[0].indexOf(spec);
    const line = lineAtOffset(starts, specOffset);
    out.push({
      specifier: spec,
      line,
      snippet: makeSnippet(rawLines, line),
      language: 'python',
      kindHint: spec.startsWith('.') ? 'relative' : 'ambiguous',
      ...(isTypeOnly ? { isTypeOnly: true } : {}),
    });
  }

  return dedupExtracted(out);
}

function extractGoImports(content: string): ExtractedImport[] {
  const { cleaned, stringSpans } = scanCLikeSource(content, { rawBackticks: true });
  const starts = buildLineStarts(cleaned);
  const rawLines = content.split('\n');
  const out: ExtractedImport[] = [];

  const addSpec = (spec: string, offset: number): void => {
    const line = lineAtOffset(starts, offset);
    out.push({
      specifier: spec,
      line,
      snippet: makeSnippet(rawLines, line),
      language: 'go',
      kindHint: spec.startsWith('./') || spec.startsWith('../') ? 'relative' : 'ambiguous',
    });
  };

  const blockRe = /\bimport\s*\(([^)]*)\)/g;
  for (const m of matchAllOutsideStrings(cleaned, blockRe, stringSpans)) {
    const mIdx = m.index;
    const block = m[1]!;
    const blockStart = mIdx + m[0].indexOf(block);
    const itemRe = /^[ \t]*(?:[A-Za-z_]\w*|\.)?[ \t]*(?:"([^"]+)"|`([^`]+)`)/gm;
    for (const im of block.matchAll(itemRe)) {
      const spec = (im[1] ?? im[2])!;
      const offset = blockStart + (im.index ?? 0) + im[0].indexOf(spec);
      addSpec(spec, offset);
    }
  }

  const singleRe = /^[ \t]*import[ \t]+(?:(?:[A-Za-z_]\w*|\.)[ \t]+)?(?:"([^"]+)"|`([^`]+)`)/gm;
  for (const m of matchAllOutsideStrings(cleaned, singleRe, stringSpans)) {
    const mIdx = m.index;
    const spec = (m[1] ?? m[2])!;
    const offset = mIdx + m[0].indexOf(spec);
    addSpec(spec, offset);
  }

  return dedupExtracted(out);
}

function extractDartImports(content: string): ExtractedImport[] {
  const { cleaned, stringSpans } = scanCLikeSource(content, {
    tripleQuotes: true,
    dartRawStrings: true,
    nestedBlockComments: true,
  });
  const starts = buildLineStarts(cleaned);
  const rawLines = content.split('\n');
  const out: ExtractedImport[] = [];
  const n = cleaned.length;

  const addUri = (spec: string, offset: number): void => {
    const line = lineAtOffset(starts, offset);
    out.push({
      specifier: spec,
      line,
      snippet: makeSnippet(rawLines, line),
      language: 'dart',
      kindHint: spec.startsWith('dart:')
        ? 'package'
        : spec.startsWith('package:')
          ? 'ambiguous'
          : 'relative',
    });
  };

  const re = /^[ \t]*(import|export|part)\s+(?:r)?(['"])([^'"]+)\2/gm;
  for (const m of matchAllOutsideStrings(cleaned, re, stringSpans)) {
    const idx = m.index;
    const directive = m[1]!;
    const spec = m[3]!;
    const offset = idx + m[0].lastIndexOf(spec);
    addUri(spec, offset);

    if (directive !== 'import' && directive !== 'export') continue;

    // Extract zero or more conditional `if (...) '<uri>'` targets belonging to this directive.
    let pos = idx + m[0].length;
    while (pos < n) {
      while (pos < n && /\s/.test(cleaned[pos]!)) pos += 1;
      const ifMatch = /^if\s*\(/.exec(cleaned.slice(pos));
      if (!ifMatch) break;
      pos += ifMatch[0].length;

      let parenDepth = 1;
      while (pos < n && parenDepth > 0) {
        if (isInsideStringSpan(pos, stringSpans)) {
          pos += 1;
          continue;
        }
        const ch = cleaned[pos]!;
        if (ch === ';') break;
        if (ch === '(') parenDepth += 1;
        else if (ch === ')') parenDepth -= 1;
        pos += 1;
      }
      if (parenDepth !== 0) break;

      while (pos < n && /\s/.test(cleaned[pos]!)) pos += 1;
      const uriMatch = /^(?:r)?(['"])([^'"]+)\1/.exec(cleaned.slice(pos));
      if (!uriMatch) break;
      const condSpec = uriMatch[2]!;
      const uriOffset = pos + (uriMatch[0].startsWith('r') ? 2 : 1);
      addUri(condSpec, uriOffset);
      pos += uriMatch[0].length;
    }
  }

  return dedupExtracted(out);
}

interface RustLeaf {
  path: string;
  offset: number;
}

function splitTopLevelCommas(text: string): Array<{ part: string; offset: number }> {
  const parts: Array<{ part: string; offset: number }> = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push({ part: text.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  parts.push({ part: text.slice(start), offset: start });
  return parts;
}

function normalizeRustUsePath(raw: string): string {
  // Rust permits newlines, spaces, and stripped comments (replaced with spaces)
  // anywhere around `::` path separators (e.g. `use crate::\n  infrastructure::Repo;`).
  return raw.replace(/\s*::\s*/g, '::').trim();
}

function expandRustUseTree(tree: string, baseOffset: number, prefix = ''): RustLeaf[] {
  const trimmed = tree.trim();
  if (!trimmed) return [];
  const leadingSpaces = tree.length - tree.trimStart().length;
  const trimmedOffset = baseOffset + leadingSpaces;

  const braceStart = trimmed.indexOf('{');
  if (braceStart === -1) {
    let clean = normalizeRustUsePath(trimmed.replace(/\s+as\s+(?:r#)?[A-Za-z_]\w*$/, ''));
    if (clean === 'self' || clean === '*') {
      return prefix ? [{ path: prefix, offset: trimmedOffset }] : [];
    }
    clean = clean.replace(/::\*$/, '');
    const full = prefix ? (clean ? `${prefix}::${clean}` : prefix) : clean;
    return full ? [{ path: full, offset: trimmedOffset }] : [];
  }

  const braceEnd = trimmed.lastIndexOf('}');
  if (braceEnd <= braceStart) return [];

  const headRaw = normalizeRustUsePath(trimmed.slice(0, braceStart)).replace(/::$/, '');
  const nextPrefix = headRaw ? (prefix ? `${prefix}::${headRaw}` : headRaw) : prefix;
  const inner = trimmed.slice(braceStart + 1, braceEnd);
  const innerOffset = trimmedOffset + braceStart + 1;

  const leaves: RustLeaf[] = [];
  for (const chunk of splitTopLevelCommas(inner)) {
    leaves.push(...expandRustUseTree(chunk.part, innerOffset + chunk.offset, nextPrefix));
  }
  return leaves;
}

interface RustInlineModuleSpan {
  name: string;
  start: number;
  end: number;
  pathAttr?: string;
  isCfgTest?: boolean;
}

function parseRustStringLiteral(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  const rawMatch = /^r(#*)"([\s\S]*)"\1$/.exec(trimmed);
  return rawMatch ? rawMatch[2] : undefined;
}

function extractRustAttributesBefore(
  cleaned: string,
  stringSpans: readonly StringSpan[],
  declStart: number,
): string[] {
  const attrs: string[] = [];
  let pos = declStart;
  while (pos > 0) {
    while (pos > 0 && /\s/.test(cleaned[pos - 1]!)) pos -= 1;
    if (pos === 0 || cleaned[pos - 1] !== ']') break;

    let depth = 1;
    let cur = pos - 1;
    while (cur > 0 && depth > 0) {
      cur -= 1;
      const sp = findEnclosingStringSpan(cur, stringSpans);
      if (sp) {
        cur = sp.start;
        continue;
      }
      const ch = cleaned[cur]!;
      if (ch === ']') depth += 1;
      else if (ch === '[') depth -= 1;
    }
    if (depth !== 0) break;

    let hashPos = cur - 1;
    while (hashPos >= 0 && /\s/.test(cleaned[hashPos]!)) hashPos -= 1;
    if (hashPos < 0 || cleaned[hashPos] !== '#') break;

    attrs.push(cleaned.slice(cur + 1, pos - 1));
    pos = hashPos;
  }
  attrs.reverse();
  return attrs;
}

function splitTopLevelCfgArgs(inner: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inQuote: '"' | "'" | null = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (inQuote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')' && depth > 0) {
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      out.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function hasCfgTestPredicate(expr: string): boolean {
  const trimmed = expr.trim();
  if (trimmed === 'test') return true;
  const allMatch = /^all\s*\(([\s\S]+)\)$/.exec(trimmed);
  if (allMatch) {
    return splitTopLevelCfgArgs(allMatch[1]!).some(hasCfgTestPredicate);
  }
  return false;
}

function isRustCfgTestAttr(attrBody: string): boolean {
  const cfgMatch = /^\s*cfg\s*\(([\s\S]+)\)\s*$/.exec(attrBody);
  if (!cfgMatch) return false;
  return hasCfgTestPredicate(cfgMatch[1]!);
}

function extractRustPathAttributeBefore(
  cleaned: string,
  stringSpans: readonly StringSpan[],
  declStart: number,
): string | undefined {
  const attrs = extractRustAttributesBefore(cleaned, stringSpans, declStart);
  for (let i = attrs.length - 1; i >= 0; i--) {
    const pathMatch = /^\s*path\s*=\s*([\s\S]+)$/.exec(attrs[i]!);
    if (pathMatch) {
      const val = parseRustStringLiteral(pathMatch[1]!);
      if (val !== undefined) return val;
    }
  }
  return undefined;
}

function extractRustInlineModuleSpans(
  cleaned: string,
  stringSpans: readonly StringSpan[],
): RustInlineModuleSpan[] {
  const headerBraces = new Map<number, { name: string; pathAttr?: string; isCfgTest?: boolean }>();
  const inlineModRe = /\b(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+(?:r#)?([A-Za-z_]\w*)\s*\{/g;
  for (const m of matchAllOutsideStrings(cleaned, inlineModRe, stringSpans)) {
    const idx = m.index;
    const pubPrefix = /^pub(?:\s*\([^)]*\))?\s+/.exec(m[0]);
    const modKwOffset = idx + (pubPrefix ? pubPrefix[0].length : 0);
    if (modKwOffset > 0) {
      const prev = cleaned[modKwOffset - 1]!;
      const prev2 = modKwOffset >= 2 ? cleaned.slice(modKwOffset - 2, modKwOffset) : '';
      if (prev === '.' || prev2 === 'r#' || prev2 === '::') continue;
    }
    const braceIdx = idx + m[0].length - 1;
    const attrs = extractRustAttributesBefore(cleaned, stringSpans, idx);
    const pathAttr = extractRustPathAttributeBefore(cleaned, stringSpans, idx);
    const isCfgTest = attrs.some(isRustCfgTestAttr);
    headerBraces.set(braceIdx, {
      name: m[1]!,
      ...(pathAttr ? { pathAttr } : {}),
      ...(isCfgTest ? { isCfgTest: true } : {}),
    });
  }
  if (headerBraces.size === 0) return [];

  const spans: RustInlineModuleSpan[] = [];
  const stack: Array<{
    name: string | null;
    pathAttr?: string;
    isCfgTest?: boolean;
    start: number;
  }> = [];
  let spanIdx = 0;

  for (let i = 0; i < cleaned.length; i++) {
    while (spanIdx < stringSpans.length && i >= stringSpans[spanIdx]!.end) {
      spanIdx += 1;
    }
    const curSpan = stringSpans[spanIdx];
    if (curSpan && i > curSpan.start && i < curSpan.end) {
      i = curSpan.end - 1;
      continue;
    }
    const ch = cleaned[i]!;
    if (ch === '{') {
      const header = headerBraces.get(i);
      stack.push({
        name: header ? header.name : null,
        ...(header?.pathAttr ? { pathAttr: header.pathAttr } : {}),
        ...(header?.isCfgTest ? { isCfgTest: true } : {}),
        start: i,
      });
    } else if (ch === '}' && stack.length > 0) {
      const frame = stack.pop()!;
      if (frame.name !== null) {
        spans.push({
          name: frame.name,
          start: frame.start,
          end: i,
          ...(frame.pathAttr ? { pathAttr: frame.pathAttr } : {}),
          ...(frame.isCfgTest ? { isCfgTest: true } : {}),
        });
      }
    }
  }

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.name !== null) {
      spans.push({
        name: frame.name,
        start: frame.start,
        end: cleaned.length,
        ...(frame.pathAttr ? { pathAttr: frame.pathAttr } : {}),
        ...(frame.isCfgTest ? { isCfgTest: true } : {}),
      });
    }
  }

  spans.sort((a, b) => a.start - b.start);
  return spans;
}

function rustInlineScopeInfoAt(
  offset: number,
  spans: readonly RustInlineModuleSpan[],
): { names: string[]; paths?: Array<string | undefined>; inCfgTest: boolean } {
  const names: string[] = [];
  const rawPaths: Array<string | undefined> = [];
  let hasAnyPath = false;
  let inCfgTest = false;
  for (const span of spans) {
    if (span.start > offset) break;
    if (offset < span.end) {
      names.push(span.name);
      rawPaths.push(span.pathAttr);
      if (span.pathAttr) hasAnyPath = true;
      if (span.isCfgTest) inCfgTest = true;
    }
  }
  return {
    names,
    ...(hasAnyPath ? { paths: rawPaths } : {}),
    inCfgTest,
  };
}

function extractRustImports(content: string): ExtractedImport[] {
  const { cleaned, stringSpans } = scanCLikeSource(content, {
    rustLifetimes: true,
    rustRawStrings: true,
    nestedBlockComments: true,
  });
  const starts = buildLineStarts(cleaned);
  const rawLines = content.split('\n');
  const out: ExtractedImport[] = [];
  const inlineModSpans = extractRustInlineModuleSpans(cleaned, stringSpans);

  const classifyRustSpec = (spec: string): ExtractedImport['kindHint'] => {
    if (
      spec === 'self' ||
      spec === 'super' ||
      spec.startsWith('crate::') ||
      spec.startsWith('super::') ||
      spec.startsWith('self::')
    ) {
      return 'relative';
    }
    return 'package';
  };

  const useRe = /\b(?:pub(?:\s*\([^)]*\))?\s+)?use\s+([^;]+);/g;
  for (const m of matchAllOutsideStrings(cleaned, useRe, stringSpans)) {
    const idx = m.index;
    const expr = m[1]!;
    const exprOffset = idx + m[0].indexOf(expr);
    const isReExport = /^pub\b/.test(m[0]);
    const itemTestAttr = extractRustAttributesBefore(cleaned, stringSpans, idx).some(
      isRustCfgTestAttr,
    );
    for (const leaf of expandRustUseTree(expr, exprOffset)) {
      const normalizedPath = leaf.path.replace(/^::\s*/, '');
      if (!normalizedPath) continue;
      const line = lineAtOffset(starts, leaf.offset);
      const scopeInfo = rustInlineScopeInfoAt(leaf.offset, inlineModSpans);
      const isTestOnly = itemTestAttr || scopeInfo.inCfgTest;
      out.push({
        specifier: normalizedPath,
        line,
        snippet: makeSnippet(rawLines, line),
        language: 'rust',
        kindHint: classifyRustSpec(normalizedPath),
        ...(isReExport ? { isReExport: true } : {}),
        ...(isTestOnly ? { isTestOnly: true } : {}),
        ...(scopeInfo.names.length > 0 ? { rustModuleScope: scopeInfo.names } : {}),
      });
    }
  }

  const externRe = /\bextern\s+crate\s+([A-Za-z_]\w*)(?:\s+as\s+[A-Za-z_]\w*)?\s*;/g;
  for (const m of matchAllOutsideStrings(cleaned, externRe, stringSpans)) {
    const idx = m.index;
    const name = m[1]!;
    const offset = idx + m[0].indexOf(name);
    const line = lineAtOffset(starts, offset);
    const scopeInfo = rustInlineScopeInfoAt(offset, inlineModSpans);
    const isTestOnly =
      scopeInfo.inCfgTest ||
      extractRustAttributesBefore(cleaned, stringSpans, idx).some(isRustCfgTestAttr);
    out.push({
      specifier: name,
      line,
      snippet: makeSnippet(rawLines, line),
      language: 'rust',
      kindHint: 'package',
      ...(isTestOnly ? { isTestOnly: true } : {}),
    });
  }

  const modRe = /\b(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+(?:r#)?([A-Za-z_]\w*)\s*;/g;
  for (const m of matchAllOutsideStrings(cleaned, modRe, stringSpans)) {
    const idx = m.index;
    const name = m[1]!;
    const offset = idx + m[0].lastIndexOf(name);
    const line = lineAtOffset(starts, offset);
    const scopeInfo = rustInlineScopeInfoAt(offset, inlineModSpans);
    const attrs = extractRustAttributesBefore(cleaned, stringSpans, idx);
    const pathAttr = extractRustPathAttributeBefore(cleaned, stringSpans, idx);
    const isTestOnly = scopeInfo.inCfgTest || attrs.some(isRustCfgTestAttr);
    out.push({
      specifier: `mod:${name}`,
      line,
      snippet: makeSnippet(rawLines, line),
      language: 'rust',
      kindHint: 'relative',
      ...(isTestOnly ? { isTestOnly: true } : {}),
      ...(pathAttr ? { rustModPath: pathAttr } : {}),
      ...(scopeInfo.names.length > 0 ? { rustModuleScope: scopeInfo.names } : {}),
      ...(scopeInfo.paths ? { rustInlineModPaths: scopeInfo.paths } : {}),
    });
  }

  return dedupExtracted(out);
}

interface JvmTreeIndex {
  byBaseName: Map<string, string[]>;
  byLastDirSeg: Map<string, string[]>;
}

const jvmTreeIndexCache = new WeakMap<ReadonlySet<string>, JvmTreeIndex>();

function getJvmTreeIndex(files: ReadonlySet<string>): JvmTreeIndex {
  const cached = jvmTreeIndexCache.get(files);
  if (cached) return cached;

  const prod: string[] = [];
  const test: string[] = [];
  for (const raw of files) {
    const norm = normalizePath(raw);
    if (!norm || !/\.(?:java|kt|kts)$/i.test(norm)) continue;
    if (isTestFile(norm)) test.push(norm);
    else prod.push(norm);
  }
  prod.sort();
  test.sort();

  const byBaseName = new Map<string, string[]>();
  const byLastDirSeg = new Map<string, string[]>();
  const seenDirs = new Set<string>();

  for (const f of [...prod, ...test]) {
    const base = posix.basename(f);
    let baseList = byBaseName.get(base);
    if (!baseList) {
      baseList = [];
      byBaseName.set(base, baseList);
    }
    baseList.push(f);

    let dir = posix.dirname(f);
    while (dir && dir !== '.' && !seenDirs.has(dir)) {
      seenDirs.add(dir);
      const lastSeg = posix.basename(dir);
      let dirList = byLastDirSeg.get(lastSeg);
      if (!dirList) {
        dirList = [];
        byLastDirSeg.set(lastSeg, dirList);
      }
      dirList.push(dir);
      const parent = posix.dirname(dir);
      dir = parent === dir ? '' : parent;
    }
  }

  const index: JvmTreeIndex = { byBaseName, byLastDirSeg };
  jvmTreeIndexCache.set(files, index);
  return index;
}

function findJvmFileAcrossRoots(
  specPath: string,
  exts: readonly string[],
  ctx: WorkspaceResolveContext,
): string | undefined {
  const sets = [ctx.extraFiles, ctx.knownFiles].filter(
    (s): s is ReadonlySet<string> => s !== undefined,
  );
  if (sets.length > 0) {
    for (const set of sets) {
      const idx = getJvmTreeIndex(set);
      for (const ext of exts) {
        const rel = `${specPath}.${ext}`;
        const base = posix.basename(rel);
        const candidates = idx.byBaseName.get(base);
        if (!candidates) continue;
        for (const f of candidates) {
          if (f === rel) return f;
        }
        const suffix = `/${rel}`;
        for (const f of candidates) {
          if (f.endsWith(suffix)) return f;
        }
      }
    }
  } else if (ctx.workspaceDir) {
    const fallbackRoots = [
      'src/main/kotlin',
      'src/main/java',
      'src/test/kotlin',
      'src/test/java',
      'app/src/main/kotlin',
      'app/src/main/java',
    ];
    for (const root of fallbackRoots) {
      for (const ext of exts) {
        const candidate = `${root}/${specPath}.${ext}`;
        if (existsRepoFile(candidate, ctx)) return candidate;
      }
    }
  }
  return undefined;
}

/**
 * Find repository directory paths whose suffix matches `pkgPath` (e.g.
 * `com/acme/orders` -> `modules/orders/src/main/java/com/acme/orders`).
 */
export function findJvmPackageDirsInTree(pkgPath: string, ctx: WorkspaceResolveContext): string[] {
  const normPkg = normalizePath(pkgPath);
  if (!normPkg) return [];
  const lastSeg = posix.basename(normPkg);
  const suffix = `/${normPkg}`;

  const out: string[] = [];
  const seen = new Set<string>();
  for (const set of [ctx.extraFiles, ctx.knownFiles]) {
    if (!set) continue;
    const dirs = getJvmTreeIndex(set).byLastDirSeg.get(lastSeg);
    if (!dirs) continue;
    for (const d of dirs) {
      if ((d === normPkg || d.endsWith(suffix)) && !seen.has(d)) {
        seen.add(d);
        out.push(d);
      }
    }
  }
  return out;
}

function findJvmPackage(cleaned: string, stringSpans: readonly StringSpan[]): string | undefined {
  for (const m of matchAllOutsideStrings(
    cleaned,
    /^[ \t]*package\s+((?:[A-Za-z_]\w*|`[^`\r\n.]+`)(?:\.(?:[A-Za-z_]\w*|`[^`\r\n.]+`))*)\s*;?/gm,
    stringSpans,
  )) {
    return m[1]?.replace(/`/g, '');
  }
  return undefined;
}

/**
 * Derive the JVM source root prefix (e.g. `src/main/kotlin`) for a file path
 * declaring `declaredPackage`, or `''` if the package starts at repo root.
 */
export function findJvmSourceRoot(normSource: string, declaredPackage: string | undefined): string {
  if (!declaredPackage) return '';
  const pkgPath = declaredPackage.replace(/\./g, '/');
  const dir = posix.dirname(normSource);
  if (dir === pkgPath) return '';
  if (dir.endsWith(`/${pkgPath}`)) {
    return dir.slice(0, dir.length - pkgPath.length - 1);
  }
  return '';
}

function buildKotlinTopLevelSurface(cleaned: string, stringSpans: readonly StringSpan[]): string {
  const n = cleaned.length;
  const out: string[] = new Array<string>(n);
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < n; i++) {
    const ch = cleaned[i]!;
    if (ch === '\n') {
      out[i] = '\n';
      continue;
    }
    if (isInsideStringSpan(i, stringSpans)) {
      out[i] = ' ';
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      out[i] = ' ';
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      out[i] = ' ';
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      out[i] = ' ';
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      out[i] = ' ';
      continue;
    }
    out[i] = braceDepth > 0 || parenDepth > 0 ? ' ' : ch;
  }

  return out.join('').replace(/^[ \t]*(?:package|import)\b[^\n]*/gm, '');
}

/**
 * Extract the declared package and top-level Kotlin symbols (classes, interfaces,
 * objects, typealiases, functions, properties) from Kotlin source text.
 */
export function extractKotlinDeclarations(content: string): {
  packageName?: string;
  symbols: string[];
} {
  const { cleaned, stringSpans } = scanCLikeSource(content, {
    tripleQuotes: true,
    nestedBlockComments: true,
  });
  const packageName = findJvmPackage(cleaned, stringSpans);
  const topLevel = buildKotlinTopLevelSurface(cleaned, stringSpans);
  const len = topLevel.length;
  const symbols = new Set<string>();

  const declRe = /\b(class|interface|object|typealias|fun|val|var)\b/g;
  for (const m of topLevel.matchAll(declRe)) {
    const kwIdx = m.index ?? 0;
    const prev = kwIdx > 0 ? topLevel[kwIdx - 1] : '';
    if (prev === '.' || prev === ':') continue;

    const kw = m[1]!;
    let pos = kwIdx + m[0].length;

    const skipWs = (): void => {
      while (pos < len && /\s/.test(topLevel[pos]!)) pos += 1;
    };
    const readIdent = (): string => {
      const start = pos;
      if (pos >= len || !/[A-Za-z_]/.test(topLevel[pos]!)) return '';
      pos += 1;
      while (pos < len && /\w/.test(topLevel[pos]!)) pos += 1;
      return topLevel.slice(start, pos);
    };
    const skipBalancedAngles = (): boolean => {
      if (topLevel[pos] !== '<') return false;
      let depth = 0;
      while (pos < len) {
        const ch = topLevel[pos]!;
        if (ch === '=' || ch === ';' || ch === '\n') return false;
        if (ch === '<') depth += 1;
        else if (ch === '>') {
          depth -= 1;
          if (depth === 0) {
            pos += 1;
            return true;
          }
        }
        pos += 1;
      }
      return false;
    };

    skipWs();

    if (kw === 'class' || kw === 'interface' || kw === 'object' || kw === 'typealias') {
      const ident = readIdent();
      if (ident) symbols.add(ident);
      continue;
    }

    // `fun interface Foo` is matched again on `interface`; skip `fun`.
    if (kw === 'fun' && topLevel.slice(pos, pos + 9) === 'interface') {
      const after = topLevel[pos + 9];
      if (after === undefined || !/\w/.test(after)) continue;
    }

    if (pos < len && topLevel[pos] === '<') {
      if (!skipBalancedAngles()) continue;
      skipWs();
    }

    const first = readIdent();
    if (!first) continue;
    let recorded = first;
    while (pos < len) {
      skipWs();
      if (pos < len && topLevel[pos] === '<') {
        if (!skipBalancedAngles()) {
          recorded = '';
          break;
        }
        skipWs();
      }
      if (pos < len && topLevel[pos] === '?') {
        pos += 1;
        skipWs();
      }
      if (pos < len && topLevel[pos] === '.') {
        pos += 1;
        skipWs();
        const nextIdent = readIdent();
        if (!nextIdent) {
          recorded = '';
          break;
        }
        recorded = nextIdent;
        continue;
      }
      break;
    }
    if (recorded) symbols.add(recorded);
  }

  return {
    ...(packageName ? { packageName } : {}),
    symbols: [...symbols],
  };
}

function extractJavaKotlinImports(
  content: string,
  language: 'java' | 'kotlin',
): { imports: ExtractedImport[]; meta: FileImportMeta } {
  const { cleaned, stringSpans } = scanCLikeSource(content, {
    tripleQuotes: true,
    rawTripleQuotes: language === 'kotlin',
    nestedBlockComments: language === 'kotlin',
  });
  const starts = buildLineStarts(cleaned);
  const rawLines = content.split('\n');
  const out: ExtractedImport[] = [];

  const declaredPackage = findJvmPackage(cleaned, stringSpans);

  const importRe =
    /^[ \t]*import\s+(?:static\s+)?((?:[A-Za-z_]\w*|`[^`\r\n.]+`)(?:\.(?:[A-Za-z_]\w*|`[^`\r\n.]+`))*(?:\.\*)?)(?:\s+as\s+(?:[A-Za-z_]\w*|`[^`\r\n.]+`))?\s*;?/gm;
  for (const m of matchAllOutsideStrings(cleaned, importRe, stringSpans)) {
    const idx = m.index;
    const rawSpec = m[1]!;
    const spec = rawSpec.replace(/`/g, '');
    const offset = idx + m[0].indexOf(rawSpec);
    const line = lineAtOffset(starts, offset);
    out.push({
      specifier: spec,
      line,
      snippet: makeSnippet(rawLines, line),
      language,
      kindHint: 'ambiguous',
    });
  }

  return {
    imports: dedupExtracted(out),
    meta: declaredPackage ? { declaredPackage } : {},
  };
}

const CS_NAMESPACE_RE = /^[ \t]*(?:file\s+)?namespace\s+([A-Za-z_][\w.]*)/gm;

function findCSharpNamespaceFromCleaned(
  cleaned: string,
  stringSpans: readonly StringSpan[],
): string | undefined {
  for (const m of matchAllOutsideStrings(cleaned, CS_NAMESPACE_RE, stringSpans)) {
    return m[1];
  }
  return undefined;
}

/**
 * Extract the primary `namespace` declaration from C# source text (ignoring
 * comments and string literals).
 */
export function extractCSharpNamespace(content: string): string | undefined {
  const { cleaned, stringSpans } = scanCLikeSource(content, {
    tripleQuotes: true,
    csharpVerbatimStrings: true,
  });
  return findCSharpNamespaceFromCleaned(cleaned, stringSpans);
}

function commonCSharpDirPrefix(a: string, b: string): string {
  const segsA = a.split('/');
  const segsB = b.split('/');
  const limit = Math.min(segsA.length, segsB.length);
  const shared: string[] = [];
  for (let i = 0; i < limit; i++) {
    if (segsA[i] !== segsB[i]) break;
    shared.push(segsA[i]!);
  }
  return shared.join('/');
}

function collapseCSharpNamespaceTargets(files: readonly string[]): string | undefined {
  // Always return the directory so classifyLayer receives a consistent
  // directory path regardless of how many files share the namespace (keep the
  // file path only when a single file sits at repository root with no dir).
  const dir = (f: string) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '');
  if (files.length === 1) return dir(files[0]!) || files[0]!;
  let shared = dir(files[0]!);
  for (let i = 1; i < files.length; i++) {
    const d = dir(files[i]!);
    shared = shared && d ? commonCSharpDirPrefix(shared, d) : '';
    if (!shared) return undefined;
  }
  return shared || undefined;
}

/**
 * Collapse a map of `repoRelPath -> declared C# namespace` into a namespace ->
 * target directory lookup table, prioritizing production files over test files.
 */
export function buildCSharpNamespaceMap(
  fileNamespaces: ReadonlyMap<string, string>,
): Map<string, string> {
  const prodByNs = new Map<string, string[]>();
  const testByNs = new Map<string, string[]>();

  for (const [rawPath, ns] of fileNamespaces) {
    const normPath = normalizePath(rawPath);
    if (!normPath || !ns) continue;
    const bucketMap = isTestFile(normPath) ? testByNs : prodByNs;
    let bucket = bucketMap.get(ns);
    if (!bucket) {
      bucket = [];
      bucketMap.set(ns, bucket);
    }
    bucket.push(normPath);
  }

  const index = new Map<string, string>();
  for (const [ns, files] of prodByNs) {
    const target = collapseCSharpNamespaceTargets(files);
    if (target) index.set(ns, target);
  }
  for (const [ns, files] of testByNs) {
    if (index.has(ns)) continue;
    const target = collapseCSharpNamespaceTargets(files);
    if (target) index.set(ns, target);
  }
  return index;
}

function extractCSharpImports(content: string): {
  imports: ExtractedImport[];
  meta: FileImportMeta;
} {
  const { cleaned, stringSpans } = scanCLikeSource(content, {
    tripleQuotes: true,
    rawTripleQuotes: true,
    variableRawTripleQuotes: true,
    csharpVerbatimStrings: true,
  });
  const starts = buildLineStarts(cleaned);
  const rawLines = content.split('\n');
  const out: ExtractedImport[] = [];

  const declaredPackage = findCSharpNamespaceFromCleaned(cleaned, stringSpans);

  const usingRe =
    /^[ \t]*(?:global\s+)?using\s+(?:static\s+)?(?:[A-Za-z_]\w*\s*=\s*)?(?:global\s*::\s*)?([A-Za-z_][\w.]*)(?:\s*<[^;\r\n]+>)?\s*;/gm;
  for (const m of matchAllOutsideStrings(cleaned, usingRe, stringSpans)) {
    const idx = m.index;
    const spec = m[1]!;
    if (spec === 'var') continue;
    const offset = idx + m[0].lastIndexOf(spec);
    const line = lineAtOffset(starts, offset);
    out.push({
      specifier: spec,
      line,
      snippet: makeSnippet(rawLines, line),
      language: 'csharp',
      kindHint: 'ambiguous',
    });
  }

  return {
    imports: dedupExtracted(out),
    meta: declaredPackage ? { declaredPackage } : {},
  };
}

export function extractImports(
  filePath: string,
  content: string,
): { imports: ExtractedImport[]; meta: FileImportMeta } {
  const language = detectArchLanguage(filePath);
  if (!language) return { imports: [], meta: {} };

  switch (language) {
    case 'typescript':
    case 'javascript':
      return {
        imports: extractJsTsImports(content, language, /\.(?:jsx|tsx)$/i.test(filePath)),
        meta: {},
      };
    case 'python':
      return { imports: extractPythonImports(content), meta: {} };
    case 'go':
      return { imports: extractGoImports(content), meta: {} };
    case 'dart':
      return { imports: extractDartImports(content), meta: {} };
    case 'rust':
      return { imports: extractRustImports(content), meta: {} };
    case 'java':
    case 'kotlin':
      return extractJavaKotlinImports(content, language);
    case 'csharp':
      return extractCSharpImports(content);
  }
}

/**
 * Strip `//` and `/* ... *\/` comments and trailing commas from JSONC
 * (`tsconfig.json`) while preserving string literal contents.
 */
function stripJsonc(text: string): string {
  const noComments = stripCLikeComments(text);
  // Remove trailing commas before `}` or `]` outside strings.
  const chars = noComments.split('');
  let quote: string | null = null;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < chars.length && /\s/.test(chars[j]!)) j += 1;
      if (chars[j] === '}' || chars[j] === ']') {
        chars[i] = ' ';
      }
    }
  }
  return chars.join('');
}

function rebaseFromDir(baseDir: string, rel: string): string {
  const cleaned = rel.replace(/\\/g, '/');
  const joined =
    baseDir && baseDir !== '.' ? posix.join(baseDir, cleaned) : posix.normalize(cleaned);
  const norm = normalizePath(joined);
  return norm === '' ? '.' : norm;
}

/** Extract relative `./` or `../` `extends` entries from a JSONC tsconfig string. */
export function extractTsConfigExtends(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(raw));
  } catch {
    return []; // malformed tsconfig shouldn't abort architecture scanning
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const ext = (parsed as { extends?: unknown }).extends;
  const entries = typeof ext === 'string' ? [ext] : Array.isArray(ext) ? ext : [];
  return entries.filter(
    (item): item is string =>
      typeof item === 'string' && (item.startsWith('./') || item.startsWith('../')),
  );
}

/** Extract project `references[].path` entries from a JSONC tsconfig string. */
export function extractTsConfigReferences(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(raw));
  } catch {
    return []; // malformed tsconfig shouldn't abort architecture scanning
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const refs = (parsed as { references?: unknown }).references;
  if (!Array.isArray(refs)) return [];
  const out: string[] = [];
  for (const item of refs) {
    if (item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string') {
      const p = (item as { path: string }).path.trim();
      if (p) out.push(p);
    }
  }
  return out;
}

interface RawTsConfigPathDef {
  definedDir: string;
  targets: string[];
  alreadyRebased?: boolean;
}

interface RawTsConfigPaths {
  baseUrl?: string;
  rawPathDefs: Record<string, RawTsConfigPathDef>;
  rootConfigDir: string;
  hasExplicitPaths: boolean;
}

function readTsConfigTarget(
  targetRel: string,
  readRelative: (relPath: string) => string | null,
): { resolvedPath: string; raw: string } | undefined {
  if (targetRel === '..' || targetRel.startsWith('../')) return undefined;
  const candidates = targetRel.endsWith('.json')
    ? [targetRel]
    : [
        targetRel,
        `${targetRel}.json`,
        targetRel === '.' ? 'tsconfig.json' : `${targetRel}/tsconfig.json`,
      ];
  for (const candidate of candidates) {
    const clean = candidate === './tsconfig.json' ? 'tsconfig.json' : normalizePath(candidate);
    if (!clean) continue;
    const raw = readRelative(clean);
    if (raw !== null) {
      return { resolvedPath: clean, raw };
    }
  }
  return undefined;
}

function rebaseTsConfigValue(rawVal: string, definedDir: string, rootConfigDir: string): string {
  if (rawVal.includes('${configDir}')) {
    const substituted = rawVal.replace(/\$\{configDir\}/g, '.');
    return rebaseFromDir(rootConfigDir, substituted);
  }
  return rebaseFromDir(definedDir, rawVal);
}

function parseTsConfigInternal(
  raw: string,
  readRelative?: (relPath: string) => string | null,
  depth = 0,
  configDir = '',
  rootConfigDir = configDir,
): RawTsConfigPaths | undefined {
  if (depth > 5) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(raw));
  } catch {
    return undefined; // malformed tsconfig shouldn't abort architecture scanning
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const obj = parsed as {
    extends?: unknown;
    references?: unknown;
    compilerOptions?: { baseUrl?: unknown; paths?: unknown };
  };

  let baseUrl: string | undefined;
  let rawPathDefs: Record<string, RawTsConfigPathDef> = {};
  let inheritedExplicitPaths = false;

  if (readRelative) {
    const extEntries =
      typeof obj.extends === 'string'
        ? [obj.extends]
        : Array.isArray(obj.extends)
          ? obj.extends
          : [];
    for (const ext of extEntries) {
      if (typeof ext !== 'string' || (!ext.startsWith('./') && !ext.startsWith('../'))) {
        continue;
      }
      const extTarget = rebaseFromDir(configDir, ext);
      const found = readTsConfigTarget(extTarget, readRelative);
      if (found) {
        const rawParentDir = posix.dirname(found.resolvedPath);
        const parentDir = rawParentDir === '.' ? '' : rawParentDir;
        const parent = parseTsConfigInternal(
          found.raw,
          readRelative,
          depth + 1,
          parentDir,
          rootConfigDir,
        );
        if (parent) {
          if (parent.baseUrl !== undefined) {
            baseUrl = parent.baseUrl;
          }
          if (parent.hasExplicitPaths) {
            inheritedExplicitPaths = true;
            rawPathDefs = { ...parent.rawPathDefs };
          }
        }
      }
    }
  }

  const co = obj.compilerOptions;
  if (typeof co?.baseUrl === 'string') {
    baseUrl = rebaseTsConfigValue(co.baseUrl, configDir, rootConfigDir);
  }
  const hasOwnPaths =
    co?.paths !== undefined && typeof co.paths === 'object' && !Array.isArray(co.paths);
  if (hasOwnPaths) {
    rawPathDefs = {};
    for (const [k, v] of Object.entries(co.paths as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        rawPathDefs[k] = {
          definedDir: configDir,
          targets: v.filter((item): item is string => typeof item === 'string'),
        };
      }
    }
  }

  // Merge solution-style `references` when present so root `tsconfig.json` (`{ files: [], references: [...] }`)
  // inherits path aliases from `./tsconfig.app.json` without overriding explicit root entries.
  let referencedExplicitPaths = false;
  if (readRelative && Array.isArray(obj.references)) {
    for (const refItem of obj.references) {
      if (
        !refItem ||
        typeof refItem !== 'object' ||
        typeof (refItem as { path?: unknown }).path !== 'string'
      ) {
        continue;
      }
      const refRel = (refItem as { path: string }).path.trim();
      if (!refRel) continue;
      const refTarget = rebaseFromDir(configDir, refRel);
      const found = readTsConfigTarget(refTarget, readRelative);
      if (!found) continue;
      const rawRefDir = posix.dirname(found.resolvedPath);
      const refDir = rawRefDir === '.' ? '' : rawRefDir;
      const refParsed = parseTsConfigInternal(found.raw, readRelative, depth + 1, refDir, refDir);
      if (!refParsed) continue;
      if (baseUrl === undefined && refParsed.baseUrl !== undefined) {
        baseUrl = refParsed.baseUrl;
      }
      if (refParsed.hasExplicitPaths) {
        referencedExplicitPaths = true;
        for (const [k, def] of Object.entries(refParsed.rawPathDefs)) {
          if (!Object.hasOwn(rawPathDefs, k)) {
            const refBase = refParsed.baseUrl ?? def.definedDir;
            rawPathDefs[k] = {
              definedDir: '',
              alreadyRebased: true,
              targets: def.targets.map((item) =>
                def.alreadyRebased
                  ? item
                  : rebaseTsConfigValue(item, refBase, refParsed.rootConfigDir),
              ),
            };
          }
        }
      }
    }
  }

  const hasExplicitPaths = hasOwnPaths || inheritedExplicitPaths || referencedExplicitPaths;
  if (baseUrl === undefined && !hasExplicitPaths) {
    return undefined;
  }
  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    rawPathDefs,
    rootConfigDir,
    hasExplicitPaths,
  };
}

export function parseTsConfigContent(
  raw: string,
  readRelative?: (relPath: string) => string | null,
  depth = 0,
  configDir = '',
): TsConfigPaths | undefined {
  const res = parseTsConfigInternal(raw, readRelative, depth, configDir, configDir);
  if (!res) return undefined;
  const paths: Record<string, string[]> = {};
  for (const [k, def] of Object.entries(res.rawPathDefs)) {
    const defaultBase = res.baseUrl ?? def.definedDir;
    paths[k] = def.targets.map((item) =>
      def.alreadyRebased ? item : rebaseTsConfigValue(item, defaultBase, res.rootConfigDir),
    );
  }
  if (res.baseUrl === undefined && Object.keys(paths).length === 0) {
    return undefined;
  }
  return {
    ...(res.baseUrl !== undefined ? { baseUrl: res.baseUrl } : {}),
    paths,
  };
}

function tokenizeGoModLine(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      break;
    }
    if (ch === '(' || ch === ')') {
      tokens.push(ch);
      i += 1;
      continue;
    }
    if (ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      let buf = '';
      while (i < line.length) {
        const c = line[i]!;
        if (quote === '"' && c === '\\' && i + 1 < line.length) {
          buf += line[i + 1]!;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        buf += c;
        i += 1;
      }
      tokens.push(buf);
      continue;
    }
    if (line.startsWith('=>', i)) {
      tokens.push('=>');
      i += 2;
      continue;
    }

    let end = i;
    while (end < line.length) {
      const c = line[end]!;
      if (
        c === ' ' ||
        c === '\t' ||
        c === '\r' ||
        c === '(' ||
        c === ')' ||
        c === '"' ||
        c === '`' ||
        (c === '/' && line[end + 1] === '/') ||
        line.startsWith('=>', end)
      ) {
        break;
      }
      end += 1;
    }
    tokens.push(line.slice(i, end));
    i = end;
  }

  return tokens;
}

function rebaseRepoRelativeDir(baseDir: string, rawDir: string): string | null {
  const normBase = normalizePath(baseDir);
  const base = normBase === '.' ? '' : normBase;
  const slashNorm = rawDir.trim().replace(/\\/g, '/');
  if (!slashNorm || slashNorm.startsWith('/') || /^[A-Za-z]:/.test(slashNorm)) {
    return null;
  }
  const joined = posix.normalize(base ? `${base}/${slashNorm}` : slashNorm);
  if (joined === '..' || joined.startsWith('../')) {
    return null;
  }
  if (joined === '.') return '';
  return joined.replace(/\/+$/, '');
}

function isLocalGoReplaceTarget(rawTarget: string): boolean {
  const slashNorm = rawTarget.trim().replace(/\\/g, '/');
  return (
    slashNorm === '.' ||
    slashNorm === '..' ||
    slashNorm.startsWith('./') ||
    slashNorm.startsWith('../')
  );
}

function parseLocalGoReplaceTokens(
  args: readonly string[],
  baseDir: string,
): GoReplaceEntry | null {
  const arrowIdx = args.indexOf('=>');
  if ((arrowIdx !== 1 && arrowIdx !== 2) || args.length !== arrowIdx + 2) {
    return null;
  }
  const modulePath = args[0]!.trim();
  const rawTarget = args[arrowIdx + 1]!;
  if (
    !modulePath ||
    modulePath.startsWith('./') ||
    modulePath.startsWith('../') ||
    modulePath.startsWith('/') ||
    /[\s()]/.test(modulePath)
  ) {
    return null;
  }
  if (!isLocalGoReplaceTarget(rawTarget)) {
    return null;
  }
  const dir = rebaseRepoRelativeDir(baseDir, rawTarget);
  if (dir === null) return null;
  return { modulePath, dir };
}

function parseGoDirectives(
  raw: string,
  baseDir = '',
): { modulePath?: string; useDirs: string[]; replaces: GoReplaceEntry[] } {
  let modulePath: string | undefined;
  const useDirs: string[] = [];
  const seenUseDirs = new Set<string>();
  const replaces: GoReplaceEntry[] = [];
  let activeBlock: 'use' | 'replace' | 'other' | null = null;

  const consumeDirective = (
    kind: 'module' | 'use' | 'replace' | 'other',
    args: readonly string[],
  ) => {
    if (args.length === 0) return;
    if (kind === 'module') {
      const candidate = args[0]!.trim();
      if (
        modulePath === undefined &&
        candidate.length > 0 &&
        !candidate.startsWith('/') &&
        !/\s/.test(candidate)
      ) {
        modulePath = candidate;
      }
      return;
    }
    if (kind === 'use') {
      for (const rawDir of args) {
        const dir = rebaseRepoRelativeDir(baseDir, rawDir);
        if (dir !== null && !seenUseDirs.has(dir)) {
          seenUseDirs.add(dir);
          useDirs.push(dir);
        }
      }
      return;
    }
    if (kind === 'replace') {
      const entry = parseLocalGoReplaceTokens(args, baseDir);
      if (entry) replaces.push(entry);
    }
  };

  for (const line of raw.split('\n')) {
    const tokens = tokenizeGoModLine(line);
    if (tokens.length === 0) continue;

    let i = 0;
    while (i < tokens.length) {
      if (activeBlock !== null) {
        const closeIdx = tokens.indexOf(')', i);
        const args = closeIdx === -1 ? tokens.slice(i) : tokens.slice(i, closeIdx);
        consumeDirective(activeBlock, args);
        if (closeIdx !== -1) {
          activeBlock = null;
          i = closeIdx + 1;
          continue;
        }
        break;
      }

      const kw = tokens[i++]!;
      const kind: 'module' | 'use' | 'replace' | 'other' =
        kw === 'module' || kw === 'use' || kw === 'replace' ? kw : 'other';
      if (i < tokens.length && tokens[i] === '(') {
        i += 1;
        const closeIdx = tokens.indexOf(')', i);
        if (closeIdx !== -1) {
          consumeDirective(kind, tokens.slice(i, closeIdx));
          i = closeIdx + 1;
          continue;
        }
        consumeDirective(kind, tokens.slice(i));
        activeBlock = kind === 'module' ? 'other' : kind;
        break;
      }

      consumeDirective(kind, tokens.slice(i));
      break;
    }
  }

  return {
    ...(modulePath !== undefined ? { modulePath } : {}),
    useDirs,
    replaces,
  };
}

export function parseGoModModule(raw: string): string | undefined {
  return parseGoDirectives(raw).modulePath;
}

export function parseGoModReplaces(raw: string, goModDir = ''): GoReplaceEntry[] {
  return parseGoDirectives(raw, goModDir).replaces;
}

export function parseGoWork(raw: string, goWorkDir = ''): GoWorkInfo {
  const { useDirs, replaces } = parseGoDirectives(raw, goWorkDir);
  return { useDirs, replaces };
}

export function parsePubspecName(raw: string): string | undefined {
  const m = raw.match(/^[ \t]*name:[ \t]*['"]?([A-Za-z0-9_-]+)['"]?/m);
  return m?.[1]?.trim();
}

function readOptionalFile(workspaceDir: string, relPath: string): string | null {
  try {
    return readFileSync(resolve(workspaceDir, relPath), 'utf-8');
  } catch {
    return null; // optional workspace metadata file
  }
}

const workspaceTsConfigCache = new WeakMap<
  WorkspaceResolveContext,
  Map<string, TsConfigPaths | null>
>();

/**
 * List normalized ancestor directory paths from `filePath`'s parent directory
 * up to the repository root (`''`).
 */
export function listAncestorDirs(filePath: string): string[] {
  const norm = normalizePath(filePath);
  if (!norm || norm === '.') return [''];
  const dirs: string[] = [];
  let dir = posix.dirname(norm);
  while (dir && dir !== '.') {
    dirs.push(dir);
    const parent = posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  dirs.push('');
  return dirs;
}

/**
 * Resolve the nearest governing `tsconfig.json` (parsed and rebased to
 * repo-root-relative paths) for `sourceFilePath`, walking upward from its
 * parent directory to the repository root.
 */
export function resolveTsConfigForFile(
  sourceFilePath: string,
  ctx: WorkspaceResolveContext,
): TsConfigPaths | undefined {
  let diskCache = ctx.workspaceDir ? workspaceTsConfigCache.get(ctx) : undefined;
  const readDiskRel = (relPath: string): string | null =>
    ctx.workspaceDir ? readOptionalFile(ctx.workspaceDir, relPath) : null;

  for (const dir of listAncestorDirs(sourceFilePath)) {
    if (ctx.tsconfigsByDir?.has(dir)) {
      const entry = ctx.tsconfigsByDir.get(dir);
      if (entry === null) continue;
      if (entry) return entry;
    }

    if (dir === '' && ctx.tsconfig) {
      return ctx.tsconfig;
    }

    if (!ctx.workspaceDir) continue;

    if (!diskCache) {
      diskCache = new Map<string, TsConfigPaths | null>();
      workspaceTsConfigCache.set(ctx, diskCache);
    }

    if (diskCache.has(dir)) {
      const cached = diskCache.get(dir);
      if (cached === null) continue;
      if (cached) return cached;
    }

    const configRelPath = dir ? `${dir}/tsconfig.json` : 'tsconfig.json';
    const jsConfigRelPath = dir ? `${dir}/jsconfig.json` : 'jsconfig.json';
    const raw =
      readOptionalFile(ctx.workspaceDir, configRelPath) ??
      readOptionalFile(ctx.workspaceDir, jsConfigRelPath);
    if (raw === null) {
      diskCache.set(dir, null);
      continue;
    }

    // Preserve a config without `baseUrl`/`paths` as a TypeScript project
    // boundary so files inside do not fall through to an unrelated root config.
    const parsed = parseTsConfigContent(raw, readDiskRel, 0, dir) ?? { paths: {} };
    diskCache.set(dir, parsed);
    return parsed;
  }

  return undefined;
}

const workspaceGoModuleCache = new WeakMap<WorkspaceResolveContext, Map<string, string | null>>();
const workspaceGoModReplacesCache = new WeakMap<
  WorkspaceResolveContext,
  Map<string, readonly GoReplaceEntry[]>
>();
const workspaceGoWorkCache = new WeakMap<WorkspaceResolveContext, Map<string, GoWorkInfo | null>>();
const workspaceDartPackageCache = new WeakMap<
  WorkspaceResolveContext,
  Map<string, string | null>
>();

interface ResolvedManifestDir {
  dir: string;
  value: string;
}

function resolveNearestManifestValue(
  sourceFilePath: string,
  ctx: WorkspaceResolveContext,
  manifestName: string,
  byDir: ReadonlyMap<string, string | null> | undefined,
  rootFallback: string | undefined,
  diskCacheMap: WeakMap<WorkspaceResolveContext, Map<string, string | null>>,
  parse: (raw: string) => string | undefined,
): ResolvedManifestDir | undefined {
  let diskCache = ctx.workspaceDir ? diskCacheMap.get(ctx) : undefined;

  for (const dir of listAncestorDirs(sourceFilePath)) {
    if (byDir?.has(dir)) {
      const entry = byDir.get(dir);
      if (entry === null) continue;
      if (entry === '') return undefined;
      if (entry) return { dir, value: entry };
    }

    if (dir === '' && rootFallback) {
      return { dir: '', value: rootFallback };
    }

    if (!ctx.workspaceDir) continue;

    if (!diskCache) {
      diskCache = new Map<string, string | null>();
      diskCacheMap.set(ctx, diskCache);
    }

    if (diskCache.has(dir)) {
      const cached = diskCache.get(dir);
      if (cached === null) continue;
      if (cached === '') return undefined;
      if (cached) return { dir, value: cached };
    }

    const relPath = dir ? `${dir}/${manifestName}` : manifestName;
    const raw = readOptionalFile(ctx.workspaceDir, relPath);
    if (raw === null) {
      diskCache.set(dir, null);
      continue;
    }

    // Preserve an existing manifest without a parseable declaration as a module/package
    // boundary so files inside do not fall through to an unrelated parent/root manifest.
    const value = parse(raw) ?? '';
    diskCache.set(dir, value);
    return value ? { dir, value } : undefined;
  }

  return undefined;
}

/**
 * Resolve the nearest governing `go.mod` module path and its repository-relative
 * directory for `sourceFilePath`, walking upward to the repository root.
 */
export function resolveGoModuleForFile(
  sourceFilePath: string,
  ctx: WorkspaceResolveContext,
): { dir: string; modulePath: string } | undefined {
  const res = resolveNearestManifestValue(
    sourceFilePath,
    ctx,
    'go.mod',
    ctx.goModulesByDir,
    ctx.goModule,
    workspaceGoModuleCache,
    parseGoModModule,
  );
  return res ? { dir: res.dir, modulePath: res.value } : undefined;
}

function resolveGoWorkForFile(
  sourceFilePath: string,
  ctx: WorkspaceResolveContext,
): { dir: string; work: GoWorkInfo } | undefined {
  let diskCache = ctx.workspaceDir ? workspaceGoWorkCache.get(ctx) : undefined;

  for (const dir of listAncestorDirs(sourceFilePath)) {
    if (ctx.goWorksByDir?.has(dir)) {
      const entry = ctx.goWorksByDir.get(dir);
      if (entry === null) continue;
      if (entry) return { dir, work: entry };
    }

    if (!ctx.workspaceDir) continue;

    if (!diskCache) {
      diskCache = new Map<string, GoWorkInfo | null>();
      workspaceGoWorkCache.set(ctx, diskCache);
    }

    if (diskCache.has(dir)) {
      const cached = diskCache.get(dir);
      if (cached === null) continue;
      if (cached) return { dir, work: cached };
    }

    const relPath = dir ? `${dir}/go.work` : 'go.work';
    const raw = readOptionalFile(ctx.workspaceDir, relPath);
    if (raw === null) {
      diskCache.set(dir, null);
      continue;
    }

    const work = parseGoWork(raw, dir);
    diskCache.set(dir, work);
    return { dir, work };
  }

  return undefined;
}

function resolveGoModuleAtDir(dir: string, ctx: WorkspaceResolveContext): string | undefined {
  if (ctx.goModulesByDir?.has(dir)) {
    const entry = ctx.goModulesByDir.get(dir);
    return entry ? entry : undefined;
  }

  if (dir === '' && ctx.goModule) {
    return ctx.goModule;
  }

  if (!ctx.workspaceDir) return undefined;

  let diskCache = workspaceGoModuleCache.get(ctx);
  if (!diskCache) {
    diskCache = new Map<string, string | null>();
    workspaceGoModuleCache.set(ctx, diskCache);
  }

  if (diskCache.has(dir)) {
    const cached = diskCache.get(dir);
    return cached ? cached : undefined;
  }

  const relPath = dir ? `${dir}/go.mod` : 'go.mod';
  const raw = readOptionalFile(ctx.workspaceDir, relPath);
  if (raw === null) {
    diskCache.set(dir, null);
    return undefined;
  }

  const value = parseGoModModule(raw) ?? '';
  diskCache.set(dir, value);
  return value || undefined;
}

function resolveGoModReplacesAtDir(
  dir: string,
  ctx: WorkspaceResolveContext,
): readonly GoReplaceEntry[] {
  if (ctx.goModReplacesByDir?.has(dir)) {
    return ctx.goModReplacesByDir.get(dir) ?? [];
  }
  if (ctx.goModulesByDir?.has(dir) && ctx.goModulesByDir.get(dir) === null) {
    return [];
  }
  if (!ctx.workspaceDir) return [];

  let diskCache = workspaceGoModReplacesCache.get(ctx);
  if (!diskCache) {
    diskCache = new Map<string, readonly GoReplaceEntry[]>();
    workspaceGoModReplacesCache.set(ctx, diskCache);
  }
  if (diskCache.has(dir)) {
    return diskCache.get(dir) ?? [];
  }

  const relPath = dir ? `${dir}/go.mod` : 'go.mod';
  const raw = readOptionalFile(ctx.workspaceDir, relPath);
  const replaces = raw === null ? [] : parseGoModReplaces(raw, dir);
  diskCache.set(dir, replaces);
  return replaces;
}

function resolveGoImport(
  specifier: string,
  normSource: string,
  ctx: WorkspaceResolveContext,
): string | undefined {
  interface GoCandidate {
    modulePath: string;
    dir: string;
    priority: number;
  }
  const candidates: GoCandidate[] = [];

  const goWork = resolveGoWorkForFile(normSource, ctx);
  if (goWork) {
    for (const rep of goWork.work.replaces) {
      candidates.push({ modulePath: rep.modulePath, dir: rep.dir, priority: 4 });
    }
    for (const useDir of goWork.work.useDirs) {
      const modPath = resolveGoModuleAtDir(useDir, ctx);
      if (modPath) {
        candidates.push({ modulePath: modPath, dir: useDir, priority: 2 });
      }
    }
  }

  const goMod = resolveGoModuleForFile(normSource, ctx);
  if (goMod) {
    for (const rep of resolveGoModReplacesAtDir(goMod.dir, ctx)) {
      candidates.push({ modulePath: rep.modulePath, dir: rep.dir, priority: 3 });
    }
    candidates.push({ modulePath: goMod.modulePath, dir: goMod.dir, priority: 1 });
  }

  let best: GoCandidate | undefined;
  for (const c of candidates) {
    if (specifier !== c.modulePath && !specifier.startsWith(`${c.modulePath}/`)) {
      continue;
    }
    if (
      best === undefined ||
      c.modulePath.length > best.modulePath.length ||
      (c.modulePath.length === best.modulePath.length && c.priority > best.priority)
    ) {
      best = c;
    }
  }

  if (!best) return undefined;
  if (specifier === best.modulePath) {
    return best.dir || '.';
  }
  const subpath = specifier.slice(best.modulePath.length + 1);
  return normalizePath(best.dir ? posix.join(best.dir, subpath) : subpath);
}

/**
 * Resolve the nearest governing `pubspec.yaml` package name and its
 * repository-relative directory for `sourceFilePath`, walking upward to root.
 */
export function resolveDartPackageForFile(
  sourceFilePath: string,
  ctx: WorkspaceResolveContext,
): { dir: string; packageName: string } | undefined {
  const res = resolveNearestManifestValue(
    sourceFilePath,
    ctx,
    'pubspec.yaml',
    ctx.dartPackagesByDir,
    ctx.dartPackage,
    workspaceDartPackageCache,
    parsePubspecName,
  );
  return res ? { dir: res.dir, packageName: res.value } : undefined;
}

const TOML_TARGET_SECTIONS = new Set(['bin', 'example', 'test', 'bench'] as const);
type TomlMultiTargetKind = 'bin' | 'example' | 'test' | 'bench';
type TomlTargetKind = 'lib' | TomlMultiTargetKind;

function stripTomlCommentOutsideStrings(
  line: string,
  state: { inMultiline: '"""' | "'''" | null },
): string {
  const out: string[] = [];
  let inBasic = false;
  let inLiteral = false;
  let i = 0;

  while (i < line.length) {
    if (state.inMultiline !== null) {
      if (state.inMultiline === '"""' && line[i] === '\\' && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line.startsWith(state.inMultiline, i)) {
        state.inMultiline = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }

    const ch = line[i]!;
    if (inBasic) {
      out.push(ch);
      if (ch === '\\' && i + 1 < line.length) {
        out.push(line[i + 1]!);
        i += 2;
        continue;
      }
      if (ch === '"') inBasic = false;
      i += 1;
      continue;
    }

    if (inLiteral) {
      out.push(ch);
      if (ch === "'") inLiteral = false;
      i += 1;
      continue;
    }

    if (ch === '#') break;
    if (line.startsWith('"""', i)) {
      state.inMultiline = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.inMultiline = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      inBasic = true;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
      out.push(ch);
      i += 1;
      continue;
    }
    out.push(ch);
    i += 1;
  }

  return out.join('');
}

function parseTomlStringValue(rawVal: string): string | undefined {
  const trimmed = rawVal.trim();
  if (trimmed.length < 2) return undefined;
  const quote = trimmed[0];
  if (quote === '"') {
    let out = '';
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1]!;
        if (next === 'n') out += '\n';
        else if (next === 't') out += '\t';
        else if (next === 'r') out += '\r';
        else out += next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        return trimmed.slice(i + 1).trim() === '' ? out : undefined;
      }
      out += ch;
    }
    return undefined;
  }
  if (quote === "'") {
    const closeIdx = trimmed.indexOf("'", 1);
    if (closeIdx === -1) return undefined;
    return trimmed.slice(closeIdx + 1).trim() === '' ? trimmed.slice(1, closeIdx) : undefined;
  }
  return undefined;
}

function parseTomlBooleanValue(rawVal: string): boolean | undefined {
  const trimmed = rawVal.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  return undefined;
}

/**
 * Parse a `Cargo.toml` manifest (subset) into crate target metadata, rebasing
 * explicit `[lib]`/`[[bin]]`/`[[example]]`/`[[test]]`/`[[bench]]` `path` entries
 * relative to `manifestDir`.
 */
export function parseCargoManifest(raw: string, manifestDir = ''): CargoManifestInfo {
  const info: CargoManifestInfo = {
    isPackage: false,
    hasLibTable: false,
    autolib: true,
    explicitTargets: [],
    namedTargets: [],
    hasExplicitLibPath: false,
    autobins: true,
    autoexamples: true,
    autotests: true,
    autobenches: true,
  };

  let section: 'none' | 'package' | 'target' | 'workspace' | 'deps' | 'dep_table' | 'other' =
    'none';
  let currentTarget: { kind: TomlTargetKind; path?: string; name?: string } | null = null;
  let currentDep: { alias: string; path?: string } | null = null;
  const normManifestDir = manifestDir ? normalizePath(manifestDir) : '';
  const workspaceMembers: string[] = [];
  const workspaceExclude: string[] = [];
  const pathDeps: Array<{ crateName: string; depDir: string }> = [];

  const flushTarget = (): void => {
    if (currentDep) {
      const dep = currentDep;
      currentDep = null;
      if (dep.path !== undefined) {
        const rebased = rebaseRepoRelativePath(normManifestDir, dep.path);
        const crateName = dep.alias.trim().replace(/-/g, '_');
        if (rebased !== undefined && crateName) {
          pathDeps.push({ crateName, depDir: rebased });
        }
      }
    }
    if (!currentTarget) return;
    const t = currentTarget;
    currentTarget = null;
    if (t.kind === 'lib') {
      info.hasLibTable = true;
      if (t.name) info.libName = t.name;
    }
    if (t.path !== undefined) {
      const cleanPath = t.path.replace(/\\/g, '/').trim();
      if (!cleanPath || cleanPath.startsWith('/')) return;
      const joined = normManifestDir
        ? posix.join(normManifestDir, cleanPath)
        : posix.normalize(cleanPath);
      const norm = normalizePath(joined);
      if (!norm || norm === '..' || norm.startsWith('../')) return;
      const rawDir = posix.dirname(norm);
      const dir = rawDir === '.' ? '' : rawDir;
      info.explicitTargets.push({ kind: t.kind, rootFile: norm, dir });
      if (t.kind === 'lib') {
        info.hasExplicitLibPath = true;
      }
      return;
    }
    if (t.kind !== 'lib' && t.name) {
      info.namedTargets.push({ kind: t.kind, name: t.name });
    }
  };

  const tomlState: { inMultiline: '"""' | "'''" | null } = { inMultiline: null };
  const rawLines = raw.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    const startedInMultiline = tomlState.inMultiline !== null;
    const firstVisible = stripTomlCommentOutsideStrings(rawLines[i]!, tomlState).trim();
    if (startedInMultiline || !firstVisible) continue;

    let visible = firstVisible;
    if (visible.includes('=')) {
      let balance =
        (visible.match(/\[/g)?.length ?? 0) -
        (visible.match(/\]/g)?.length ?? 0) +
        (visible.match(/\{/g)?.length ?? 0) -
        (visible.match(/\}/g)?.length ?? 0);
      while (balance > 0 && i + 1 < rawLines.length) {
        i += 1;
        const contStartMultiline = tomlState.inMultiline !== null;
        const nextVisible = stripTomlCommentOutsideStrings(rawLines[i]!, tomlState).trim();
        if (contStartMultiline || !nextVisible) continue;
        visible += ` ${nextVisible}`;
        balance +=
          (nextVisible.match(/\[/g)?.length ?? 0) -
          (nextVisible.match(/\]/g)?.length ?? 0) +
          (nextVisible.match(/\{/g)?.length ?? 0) -
          (nextVisible.match(/\}/g)?.length ?? 0);
      }
    }

    if (visible.startsWith('[[') && visible.endsWith(']]')) {
      flushTarget();
      const header = visible.slice(2, -2).trim();
      if (TOML_TARGET_SECTIONS.has(header as TomlMultiTargetKind)) {
        info.isPackage = true;
        section = 'target';
        currentTarget = { kind: header as TomlMultiTargetKind };
      } else {
        section = 'other';
      }
      continue;
    }

    if (visible.startsWith('[') && visible.endsWith(']')) {
      flushTarget();
      const header = visible.slice(1, -1).trim();
      if (header === 'package') {
        info.isPackage = true;
        section = 'package';
      } else if (header === 'lib') {
        info.isPackage = true;
        section = 'target';
        currentTarget = { kind: 'lib' };
      } else if (header === 'workspace') {
        section = 'workspace';
      } else if (
        header === 'dependencies' ||
        header === 'dev-dependencies' ||
        header === 'build-dependencies' ||
        /^target\.[^.]+\.(?:dependencies|dev-dependencies|build-dependencies)$/.test(header)
      ) {
        section = 'deps';
      } else {
        const depTableMatch = header.match(
          /^(?:dependencies|dev-dependencies|build-dependencies)\.([A-Za-z0-9_-]+)$/,
        );
        if (depTableMatch?.[1]) {
          section = 'dep_table';
          currentDep = { alias: depTableMatch[1] };
        } else {
          section = 'other';
        }
      }
      continue;
    }

    const eqIdx = visible.indexOf('=');
    if (eqIdx === -1) continue;
    const key = visible.slice(0, eqIdx).trim();
    const rawVal = visible.slice(eqIdx + 1).trim();

    if (section === 'package') {
      if (key === 'name') {
        const s = parseTomlStringValue(rawVal);
        if (s) info.packageName = s;
      } else if (key === 'autolib') {
        const b = parseTomlBooleanValue(rawVal);
        if (b !== undefined) info.autolib = b;
      } else if (key === 'autobins') {
        const b = parseTomlBooleanValue(rawVal);
        if (b !== undefined) info.autobins = b;
      } else if (key === 'autoexamples') {
        const b = parseTomlBooleanValue(rawVal);
        if (b !== undefined) info.autoexamples = b;
      } else if (key === 'autotests') {
        const b = parseTomlBooleanValue(rawVal);
        if (b !== undefined) info.autotests = b;
      } else if (key === 'autobenches') {
        const b = parseTomlBooleanValue(rawVal);
        if (b !== undefined) info.autobenches = b;
      }
    } else if (section === 'target' && currentTarget) {
      if (key === 'path') {
        const s = parseTomlStringValue(rawVal);
        if (s !== undefined) currentTarget.path = s;
      } else if (key === 'name') {
        const s = parseTomlStringValue(rawVal);
        if (s !== undefined) currentTarget.name = s;
      }
    } else if (section === 'workspace' && (key === 'members' || key === 'exclude')) {
      const targetArr = key === 'members' ? workspaceMembers : workspaceExclude;
      for (const m of rawVal.matchAll(/(['"])([^'"]+)\1/g)) {
        const pat = m[2]?.replace(/\\/g, '/').trim().replace(/\/+$/, '');
        if (!pat) continue;
        const rebased = normManifestDir ? posix.join(normManifestDir, pat) : pat;
        const clean = normalizePath(rebased);
        if (clean && !clean.startsWith('..')) {
          targetArr.push(clean);
        }
      }
    } else if (section === 'deps' && rawVal.startsWith('{')) {
      const pathMatch = rawVal.match(/\bpath\s*=\s*(['"])([^'"]+)\1/);
      if (pathMatch?.[2]) {
        const crateName = key.replace(/['"]/g, '').trim().replace(/-/g, '_');
        const rebased = rebaseRepoRelativePath(normManifestDir, pathMatch[2]);
        if (rebased !== undefined && crateName) {
          pathDeps.push({ crateName, depDir: rebased });
        }
      }
    } else if (section === 'dep_table' && currentDep) {
      if (key === 'path') {
        const s = parseTomlStringValue(rawVal);
        if (s !== undefined) currentDep.path = s;
      }
    }
  }

  flushTarget();
  if (workspaceMembers.length > 0) info.workspaceMembers = workspaceMembers;
  if (workspaceExclude.length > 0) info.workspaceExclude = workspaceExclude;
  if (pathDeps.length > 0) info.pathDeps = pathDeps;
  return info;
}

const workspaceCargoManifestCache = new WeakMap<
  WorkspaceResolveContext,
  Map<string, CargoManifestInfo | null>
>();

function resolveCargoManifestForFile(
  sourceFilePath: string,
  ctx: WorkspaceResolveContext,
): { dir: string; manifest: CargoManifestInfo } | undefined {
  let diskCache = ctx.workspaceDir ? workspaceCargoManifestCache.get(ctx) : undefined;

  for (const dir of listAncestorDirs(sourceFilePath)) {
    if (dir === '..' || dir.startsWith('../')) continue;

    if (ctx.cargoManifestsByDir?.has(dir)) {
      const entry = ctx.cargoManifestsByDir.get(dir);
      if (entry === null) continue;
      if (entry?.isPackage) return { dir, manifest: entry };
      // `[workspace]`-only root Cargo.toml does not act as a crate package boundary.
      continue;
    }

    if (!ctx.workspaceDir) continue;

    if (!diskCache) {
      diskCache = new Map<string, CargoManifestInfo | null>();
      workspaceCargoManifestCache.set(ctx, diskCache);
    }

    if (diskCache.has(dir)) {
      const cached = diskCache.get(dir);
      if (cached?.isPackage) return { dir, manifest: cached };
      continue;
    }

    const relPath = dir ? `${dir}/Cargo.toml` : 'Cargo.toml';
    const raw = readOptionalFile(ctx.workspaceDir, relPath);
    if (raw === null) {
      diskCache.set(dir, null);
      continue;
    }

    const parsed = parseCargoManifest(raw, dir);
    diskCache.set(dir, parsed);
    if (parsed.isPackage) {
      return { dir, manifest: parsed };
    }
  }

  return undefined;
}

const WORKSPACE_SCAN_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  '.dart_tool',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'venv',
]);

function matchesWorkspaceDirGlobs(dir: string, patterns: readonly string[]): boolean {
  const positives = patterns.filter((p) => !p.startsWith('!')).map((p) => p.replace(/\/+$/, ''));
  if (positives.length === 0 || !positives.some((p) => matchesGlob(dir, p))) {
    return false;
  }
  const negatives = patterns
    .filter((p) => p.startsWith('!'))
    .map((p) => p.slice(1).replace(/\/+$/, ''))
    .filter(Boolean);
  return !negatives.some((p) => matchesGlob(dir, p));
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
      if (existsSync(resolve(absDir, manifestName))) {
        found.push(relDir);
      }
    }
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      // Unreadable/permission-restricted workspace subtree; skip without aborting scan.
      return;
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

function resolveRustLibTargetFromManifest(
  manifest: CargoManifestInfo,
  pkgDir: string,
  existsFn: (repoPath: string) => boolean,
): { crateName: string; dir: string; rootFile: string } | undefined {
  const rawName = manifest.libName ?? manifest.packageName;
  if (!rawName) return undefined;
  const crateName = rawName.trim().replace(/-/g, '_');
  if (!crateName) return undefined;
  const explicitLib = manifest.explicitTargets.find((t) => t.kind === 'lib');
  if (explicitLib) {
    return { crateName, dir: explicitLib.dir, rootFile: explicitLib.rootFile };
  }
  if (!manifest.autolib && !manifest.hasLibTable) return undefined;
  const defaultLibFile = pkgDir ? `${pkgDir}/src/lib.rs` : 'src/lib.rs';
  const defaultLibDir = pkgDir ? `${pkgDir}/src` : 'src';
  if (manifest.hasLibTable || existsFn(defaultLibFile)) {
    return { crateName, dir: defaultLibDir, rootFile: defaultLibFile };
  }
  return undefined;
}

const workspacePkgImportsCache = new WeakMap<
  WorkspaceResolveContext,
  Map<string, PackageSubpathImports | null>
>();

function resolvePackageImportsForFile(
  sourceFilePath: string,
  ctx: WorkspaceResolveContext,
): PackageSubpathImports | undefined {
  let diskCache = ctx.workspaceDir ? workspacePkgImportsCache.get(ctx) : undefined;
  for (const dir of listAncestorDirs(sourceFilePath)) {
    if (ctx.packageImportsByDir?.has(dir)) {
      const entry = ctx.packageImportsByDir.get(dir);
      // `null` means no package.json exists at PR HEAD in `dir`; any object
      // (even with empty `imports: {}`) marks the nearest package boundary and stops upward lookup.
      if (entry === null) continue;
      if (entry) return entry;
    }
    if (!ctx.workspaceDir) continue;
    diskCache ??= (() => {
      const m = new Map<string, PackageSubpathImports | null>();
      workspacePkgImportsCache.set(ctx, m);
      return m;
    })();
    if (diskCache.has(dir)) {
      const cached = diskCache.get(dir);
      if (cached === null) continue;
      if (cached) return cached;
    }
    const relPath = dir ? `${dir}/package.json` : 'package.json';
    const raw = readOptionalFile(ctx.workspaceDir, relPath);
    if (raw === null) {
      diskCache.set(dir, null);
      continue;
    }
    const parsed = parsePackageJsonInfo(raw);
    const val: PackageSubpathImports = { dir, imports: parsed?.imports ?? {} };
    diskCache.set(dir, val);
    return val;
  }
  return undefined;
}

const workspaceDartPubspecInfoCache = new WeakMap<
  WorkspaceResolveContext,
  Map<string, PubspecInfo | null>
>();

function resolveDartPubspecForFile(
  sourceFilePath: string,
  ctx: WorkspaceResolveContext,
): { dir: string; info: PubspecInfo } | undefined {
  let diskCache = ctx.workspaceDir ? workspaceDartPubspecInfoCache.get(ctx) : undefined;
  for (const dir of listAncestorDirs(sourceFilePath)) {
    if (ctx.dartPubspecsByDir?.has(dir)) {
      const entry = ctx.dartPubspecsByDir.get(dir);
      if (entry === null) continue;
      if (entry) return { dir, info: entry };
    }
    if (!ctx.workspaceDir) continue;
    diskCache ??= (() => {
      const m = new Map<string, PubspecInfo | null>();
      workspaceDartPubspecInfoCache.set(ctx, m);
      return m;
    })();
    if (diskCache.has(dir)) {
      const cached = diskCache.get(dir);
      if (cached === null) continue;
      if (cached) return { dir, info: cached };
    }
    const relPath = dir ? `${dir}/pubspec.yaml` : 'pubspec.yaml';
    const raw = readOptionalFile(ctx.workspaceDir, relPath);
    if (raw === null) {
      diskCache.set(dir, null);
      continue;
    }
    const parsed = parsePubspecInfo(raw, dir);
    diskCache.set(dir, parsed);
    // Any existing `pubspec.yaml` acts as a package boundary (even without `name`),
    // blocking inheritance from unrelated ancestor `pubspec.yaml` files.
    return { dir, info: parsed };
  }
  return undefined;
}

const PYTHON_MONOREPO_CONTAINERS = new Set(['services', 'apps', 'packages', 'libs']);

function collectPythonRootsFromKnownFiles(files: ReadonlySet<string>): string[] {
  const roots = new Set<string>();
  for (const rawFile of files) {
    if (!rawFile.endsWith('.py')) continue;
    const norm = normalizePath(rawFile);
    const segs = norm.split('/').filter(Boolean);
    for (let i = 0; i < segs.length - 1; i += 1) {
      if (segs[i] === 'src') {
        const prefix = segs.slice(0, i + 1).join('/');
        if (prefix !== 'src' && !files.has(`${prefix}/__init__.py`)) {
          roots.add(prefix);
        }
      }
    }
    if (segs[0] === 'backend' && segs.length >= 2 && !files.has('backend/__init__.py')) {
      roots.add('backend');
    }
    if (
      segs[0] &&
      PYTHON_MONOREPO_CONTAINERS.has(segs[0]) &&
      segs.length >= 4 &&
      segs.at(-1) === '__init__.py' &&
      segs[2] !== 'src'
    ) {
      const serviceRoot = `${segs[0]}/${segs[1]}`;
      if (!files.has(`${serviceRoot}/__init__.py`)) {
        roots.add(serviceRoot);
      }
    }
  }
  return [...roots].sort();
}

const knownFilesPythonRootsCache = new WeakMap<ReadonlySet<string>, string[]>();

function getPythonRootsFromKnownFiles(files: ReadonlySet<string>): string[] {
  let cached = knownFilesPythonRootsCache.get(files);
  if (!cached) {
    cached = collectPythonRootsFromKnownFiles(files);
    knownFilesPythonRootsCache.set(files, cached);
  }
  return cached;
}

export function loadWorkspaceResolveContext(
  workspaceDir?: string,
  opts: { knownFiles?: ReadonlySet<string> } = {},
): WorkspaceResolveContext {
  const ctx: WorkspaceResolveContext = {
    ...(workspaceDir !== undefined ? { workspaceDir } : {}),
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

  // Hydrate Node workspaces from root `package.json` and `pnpm-workspace.yaml`.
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

  // Hydrate Cargo workspace / member crates from root `Cargo.toml` and `knownFiles`.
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

  // Hydrate Dart workspace packages declared in root `pubspec.yaml` (`workspace:` / `path:`).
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

  // Hydrate Python module roots from `pyproject.toml` files and monorepo dirs.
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

function existsRepoFile(path: string, ctx: WorkspaceResolveContext): boolean {
  const norm = normalizePath(path);
  if (!norm) return false;
  if (ctx.extraFiles?.has(norm)) return true;
  if (ctx.knownFiles) {
    return ctx.knownFiles.has(norm);
  }
  if (!ctx.workspaceDir) return false;
  try {
    return statSync(resolve(ctx.workspaceDir, norm)).isFile();
  } catch {
    return false; // candidate path absent on disk
  }
}

const repoPrefixCache = new WeakMap<ReadonlySet<string>, Set<string>>();

function getRepoPrefixSet(files: ReadonlySet<string>): Set<string> {
  const cached = repoPrefixCache.get(files);
  if (cached) return cached;
  const prefixes = new Set<string>();
  for (const file of files) {
    let idx = file.lastIndexOf('/');
    while (idx > 0) {
      const dir = file.slice(0, idx);
      if (prefixes.has(dir)) break;
      prefixes.add(dir);
      idx = dir.lastIndexOf('/');
    }
  }
  repoPrefixCache.set(files, prefixes);
  return prefixes;
}

function existsRepoPrefix(prefixDir: string, ctx: WorkspaceResolveContext): boolean {
  const norm = normalizePath(prefixDir);
  if (!norm) return false;
  if (ctx.extraFiles && getRepoPrefixSet(ctx.extraFiles).has(norm)) {
    return true;
  }
  if (ctx.knownFiles) {
    return getRepoPrefixSet(ctx.knownFiles).has(norm);
  }
  if (!ctx.workspaceDir) return false;
  try {
    return existsSync(resolve(ctx.workspaceDir, norm));
  } catch {
    return false; // directory probe failed
  }
}

function expandTsJsCandidatePaths(basePath: string): string[] {
  const norm = normalizePath(basePath);
  if (!norm) return [];

  // ESM TS conventions import `.js` / `.mjs` / `.cjs` while the file on disk is `.ts*`.
  if (norm.endsWith('.js')) {
    const stem = norm.slice(0, -3);
    return [norm, `${stem}.ts`, `${stem}.tsx`, `${stem}.d.ts`];
  }
  if (norm.endsWith('.jsx')) {
    const stem = norm.slice(0, -4);
    return [norm, `${stem}.tsx`, `${stem}.ts`, `${stem}.d.ts`];
  }
  if (norm.endsWith('.mjs')) {
    const stem = norm.slice(0, -4);
    return [norm, `${stem}.mts`, `${stem}.d.mts`];
  }
  if (norm.endsWith('.cjs')) {
    const stem = norm.slice(0, -4);
    return [norm, `${stem}.cts`, `${stem}.d.cts`];
  }

  const suffixCandidates = [
    `${norm}.ts`,
    `${norm}.tsx`,
    `${norm}.mts`,
    `${norm}.cts`,
    `${norm}.d.ts`,
    `${norm}.js`,
    `${norm}.jsx`,
    `${norm}.mjs`,
    `${norm}.cjs`,
    `${norm}/index.ts`,
    `${norm}/index.tsx`,
    `${norm}/index.d.ts`,
    `${norm}/index.js`,
    `${norm}/index.jsx`,
  ];
  // Put `.ts*`/`.js*`/index candidates before the extensionless path when no extension is present
  // so remote file probes check real file paths first.
  return /\.[^/]+$/.test(norm) ? [norm, ...suffixCandidates] : [...suffixCandidates, norm];
}

function resolveTsJsCandidate(basePath: string, ctx: WorkspaceResolveContext): string {
  const norm = normalizePath(basePath);
  const candidates = expandTsJsCandidatePaths(norm);
  for (const c of candidates) {
    if (existsRepoFile(c, ctx)) return c;
  }
  return norm;
}

interface BestTsConfigPathMatch {
  exact: boolean;
  prefixLen: number;
  suffixLen: number;
  wildcard: string;
  targets: string[];
}

function findMatchingTsConfigPaths(
  specifier: string,
  tsconfig: TsConfigPaths,
): BestTsConfigPathMatch[] {
  const matches: BestTsConfigPathMatch[] = [];

  for (const [pattern, targets] of Object.entries(tsconfig.paths)) {
    if (targets.length === 0) continue;
    const starIdx = pattern.indexOf('*');
    if (starIdx === -1) {
      if (specifier === pattern) {
        matches.push({
          exact: true,
          prefixLen: pattern.length,
          suffixLen: 0,
          wildcard: '',
          targets,
        });
      }
      continue;
    }
    if (pattern.indexOf('*', starIdx + 1) !== -1) continue;
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix)
    ) {
      matches.push({
        exact: false,
        prefixLen: prefix.length,
        suffixLen: suffix.length,
        wildcard: specifier.slice(prefix.length, specifier.length - suffix.length),
        targets,
      });
    }
  }

  matches.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (b.prefixLen !== a.prefixLen) return b.prefixLen - a.prefixLen;
    return b.suffixLen - a.suffixLen;
  });
  return matches;
}

/**
 * Return true when `specifier` explicitly matches a configured `tsconfig.paths` pattern
 * (as opposed to falling back only to `tsconfig.baseUrl`).
 */
export function hasExplicitTsConfigPathMatch(specifier: string, tsconfig: TsConfigPaths): boolean {
  return findMatchingTsConfigPaths(specifier, tsconfig).length > 0;
}

/**
 * List candidate repo-relative file paths for a non-relative JS/TS specifier
 * under the parsed `tsconfig.paths` and `tsconfig.baseUrl` configuration.
 */
export function listTsConfigAliasCandidates(specifier: string, tsconfig: TsConfigPaths): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushAll = (basePath: string): void => {
    for (const candidate of expandTsJsCandidatePaths(basePath)) {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        out.push(candidate);
      }
    }
  };

  for (const match of findMatchingTsConfigPaths(specifier, tsconfig)) {
    for (const target of match.targets) {
      const substituted = match.exact ? target : target.replace('*', match.wildcard);
      pushAll(substituted);
    }
  }
  if (tsconfig.baseUrl) {
    const basePrefix = tsconfig.baseUrl !== '.' ? `${tsconfig.baseUrl}/` : '';
    pushAll(posix.join(basePrefix, specifier));
  }
  return out;
}

function matchTsConfigAlias(
  specifier: string,
  tsconfig: TsConfigPaths,
  ctx: WorkspaceResolveContext,
): string | undefined {
  const matches = findMatchingTsConfigPaths(specifier, tsconfig);

  if (matches.length > 0) {
    const hasRepoTree = Boolean(ctx.knownFiles || ctx.workspaceDir);
    for (const match of matches) {
      for (const target of match.targets) {
        const substituted = match.exact ? target : target.replace('*', match.wildcard);
        const joined = normalizePath(substituted);
        const resolved = resolveTsJsCandidate(joined, ctx);
        if (existsRepoFile(resolved, ctx)) {
          return resolved;
        }
      }
    }
    const top = matches[0]!;
    const firstTarget = top.targets[0];
    const isCatchAllWildcard = !top.exact && top.prefixLen === 0 && top.suffixLen === 0;
    if (!hasRepoTree && !isCatchAllWildcard && firstTarget !== undefined) {
      const substituted = top.exact ? firstTarget : firstTarget.replace('*', top.wildcard);
      return normalizePath(substituted);
    }
  }

  if (tsconfig.baseUrl) {
    const basePrefix = tsconfig.baseUrl !== '.' ? `${tsconfig.baseUrl}/` : '';
    const joined = normalizePath(posix.join(basePrefix, specifier));
    const resolved = resolveTsJsCandidate(joined, ctx);
    if (existsRepoFile(resolved, ctx)) return resolved;
  }
  return undefined;
}

export function extractNpmPackageName(specifier: string): string {
  if (specifier.startsWith('node:')) return specifier;
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0] ?? specifier;
}

function joinRelativePosix(sourceFilePath: string, relSpec: string): string {
  const dir = posix.dirname(normalizePath(sourceFilePath));
  const raw = dir === '.' ? relSpec : posix.join(dir, relSpec);
  return normalizePath(posix.normalize(raw));
}

const KNOWN_EXTERNAL_JVM_PREFIXES = [
  'java.',
  'javax.',
  'jakarta.',
  'kotlin.',
  'kotlinx.',
  'scala.',
  'org.springframework.',
  'org.hibernate.',
  'io.ktor.',
  'org.junit.',
  'org.slf4j.',
  'com.fasterxml.',
];

function resolveRelativePythonSpec(
  specifier: string,
  normSource: string,
  ctx: WorkspaceResolveContext,
): { resolvedPath: string; matchedRepo: boolean } {
  const dotMatch = specifier.match(/^(\.+)(.*)$/);
  const dots = dotMatch?.[1]?.length ?? 1;
  const remainder = (dotMatch?.[2] ?? '').replace(/^\./, '').replace(/\./g, '/');
  let dir = posix.dirname(normSource);
  for (let i = 1; i < dots; i++) {
    dir = posix.dirname(dir);
  }
  const joined = normalizePath(
    dir === '.' ? remainder : remainder ? posix.join(dir, remainder) : dir,
  );
  const pyFile = `${joined}.py`;
  const pyInit = `${joined}/__init__.py`;
  if (existsRepoFile(pyFile, ctx)) return { resolvedPath: pyFile, matchedRepo: true };
  if (existsRepoFile(pyInit, ctx)) return { resolvedPath: pyInit, matchedRepo: true };
  if (existsRepoPrefix(joined, ctx)) return { resolvedPath: joined, matchedRepo: true };
  return { resolvedPath: joined, matchedRepo: false };
}

function resolveAbsolutePythonSpec(
  specifier: string,
  normSource: string,
  ctx: WorkspaceResolveContext,
): { resolvedPath?: string; packageName?: string; matchedRepo: boolean } {
  const modPath = specifier.replace(/\./g, '/');
  const candidateRoots: string[] = [];
  const addCandidateRoot = (r: string): void => {
    const clean = normalizePath(r);
    const val = clean === '.' ? '' : clean;
    if (!candidateRoots.includes(val)) candidateRoots.push(val);
  };
  addCandidateRoot('');
  addCandidateRoot('src');
  for (const r of ctx.pythonRoots ?? []) addCandidateRoot(r);
  if (ctx.knownFiles) {
    for (const r of getPythonRootsFromKnownFiles(ctx.knownFiles)) addCandidateRoot(r);
  }
  for (const dir of listAncestorDirs(normSource)) {
    if (dir && (dir === 'src' || dir.endsWith('/src') || dir === 'backend')) {
      addCandidateRoot(dir);
    }
  }

  // Prioritize non-empty roots that enclose `normSource` (longest/most specific first)
  // before fallback repo roots and sibling service roots so same-named modules inside
  // another monorepo service cannot shadow the importing service's own module;
  // addressing #4819154790 (review).
  const enclosingRoots = candidateRoots
    .filter((r) => r !== '' && normSource.startsWith(`${r}/`))
    .sort((a, b) => b.length - a.length);
  const searchRoots: string[] = [...enclosingRoots];
  for (const r of ['', 'src', ...candidateRoots]) {
    if (!searchRoots.includes(r)) searchRoots.push(r);
  }

  for (const root of searchRoots) {
    const base = root ? `${root}/${modPath}` : modPath;
    for (const c of [`${base}.py`, `${base}/__init__.py`]) {
      if (existsRepoFile(c, ctx)) return { resolvedPath: c, matchedRepo: true };
    }
  }
  for (const root of searchRoots) {
    const base = root ? `${root}/${modPath}` : modPath;
    if (existsRepoPrefix(base, ctx)) {
      return { resolvedPath: base, matchedRepo: true };
    }
  }

  // Algebraic fallback when files aren't on disk: match top-level package
  // against the source file's own root package directory.
  const sourceSegs = normSource.split('/').filter(Boolean);
  const firstImportSeg = modPath.split('/')[0];
  if (firstImportSeg) {
    if (sourceSegs[0] === firstImportSeg) {
      return { resolvedPath: modPath, matchedRepo: false };
    }
    if (sourceSegs[0] === 'src' && sourceSegs[1] === firstImportSeg) {
      return { resolvedPath: `src/${modPath}`, matchedRepo: false };
    }
    for (const root of searchRoots) {
      if (!root) continue;
      if (normSource.startsWith(`${root}/${firstImportSeg}/`)) {
        return { resolvedPath: `${root}/${modPath}`, matchedRepo: false };
      }
    }
  }
  return { packageName: firstImportSeg ?? specifier, matchedRepo: false };
}

function resolveSinglePythonSpec(
  specifier: string,
  normSource: string,
  line: number,
  snippet: string,
  ctx: WorkspaceResolveContext,
  isTypeOnly?: boolean,
): ResolvedImport {
  if (specifier.startsWith('.')) {
    const rel = resolveRelativePythonSpec(specifier, normSource, ctx);
    return {
      specifier,
      line,
      snippet,
      language: 'python',
      resolvedPath: rel.resolvedPath,
      ...(isTypeOnly ? { isTypeOnly: true } : {}),
    };
  }
  const abs = resolveAbsolutePythonSpec(specifier, normSource, ctx);
  return {
    specifier,
    line,
    snippet,
    language: 'python',
    ...(abs.resolvedPath !== undefined ? { resolvedPath: abs.resolvedPath } : {}),
    ...(abs.packageName !== undefined ? { packageName: abs.packageName } : {}),
    ...(isTypeOnly ? { isTypeOnly: true } : {}),
  };
}

function resolvePythonSubmodules(
  imp: ExtractedImport,
  normSource: string,
  ctx: WorkspaceResolveContext,
): ResolvedImport[] {
  const typeOnlySpread = imp.isTypeOnly ? { isTypeOnly: true as const } : {};
  if (!imp.importedNames || imp.importedNames.length === 0) {
    return [
      resolveSinglePythonSpec(
        imp.specifier,
        normSource,
        imp.line,
        imp.snippet,
        ctx,
        imp.isTypeOnly,
      ),
    ];
  }

  const hasRepoTree = Boolean(ctx.workspaceDir || ctx.knownFiles);
  const sourceSegs = normSource.split('/').filter(Boolean);
  const matchedSubs: ResolvedImport[] = [];
  let hasNonSubmodule = false;

  for (const item of imp.importedNames) {
    const subSpec = imp.specifier.endsWith('.')
      ? `${imp.specifier}${item.name}`
      : `${imp.specifier}.${item.name}`;

    if (subSpec.startsWith('.')) {
      const rel = resolveRelativePythonSpec(subSpec, normSource, ctx);
      if (rel.matchedRepo) {
        matchedSubs.push({
          specifier: subSpec,
          line: item.line,
          snippet: imp.snippet,
          language: 'python',
          resolvedPath: rel.resolvedPath,
          ...typeOnlySpread,
        });
        continue;
      }
      hasNonSubmodule = true;
      continue;
    }

    const abs = resolveAbsolutePythonSpec(subSpec, normSource, ctx);
    if (abs.matchedRepo && abs.resolvedPath) {
      matchedSubs.push({
        specifier: subSpec,
        line: item.line,
        snippet: imp.snippet,
        language: 'python',
        resolvedPath: abs.resolvedPath,
        ...typeOnlySpread,
      });
      continue;
    }

    // Without a repo tree (`ctx.knownFiles`/`workspaceDir`), treat a lowercase
    // name imported from a single-segment root matching this file's root
    // (e.g. `from src import infrastructure`) as a submodule, while leaving
    // class names and multi-segment module imports (`from pkg.mod import fn`)
    // anchored to `pkg.mod`.
    if (
      !hasRepoTree &&
      !imp.specifier.includes('.') &&
      /^[a-z][a-z0-9_]*$/.test(item.name) &&
      abs.resolvedPath
    ) {
      const matchesOwnRoot =
        sourceSegs[0] === imp.specifier ||
        (sourceSegs[0] === 'src' && sourceSegs[1] === imp.specifier);
      if (matchesOwnRoot) {
        matchedSubs.push({
          specifier: subSpec,
          line: item.line,
          snippet: imp.snippet,
          language: 'python',
          resolvedPath: abs.resolvedPath,
          ...typeOnlySpread,
        });
        continue;
      }
    }

    hasNonSubmodule = true;
  }

  if (matchedSubs.length === 0) {
    return [
      resolveSinglePythonSpec(
        imp.specifier,
        normSource,
        imp.line,
        imp.snippet,
        ctx,
        imp.isTypeOnly,
      ),
    ];
  }
  if (hasNonSubmodule) {
    return [
      ...matchedSubs,
      resolveSinglePythonSpec(
        imp.specifier,
        normSource,
        imp.line,
        imp.snippet,
        ctx,
        imp.isTypeOnly,
      ),
    ];
  }
  return matchedSubs;
}

/**
 * Resolve all {@link ExtractedImport} entries, flattening Python
 * `from pkg import submod1, submod2` statements into individual resolved paths.
 */
export function resolveImports(
  imports: readonly ExtractedImport[],
  sourceFilePath: string,
  ctx: WorkspaceResolveContext,
  fileMeta: FileImportMeta = {},
): ResolvedImport[] {
  const normSource = normalizePath(sourceFilePath);
  const out: ResolvedImport[] = [];
  for (const imp of imports) {
    if (imp.language === 'python') {
      out.push(...resolvePythonSubmodules(imp, normSource, ctx));
    } else {
      out.push(resolveImport(imp, sourceFilePath, ctx, fileMeta));
    }
  }
  return out;
}

interface RustCrateTarget {
  dir: string;
  rootFile?: string;
}

type RustTargetKind = 'lib' | 'bin' | 'example' | 'test' | 'bench';

interface RustTargetCandidate {
  dir: string;
  rootFile?: string;
  kind: RustTargetKind;
  explicit: boolean;
}

const RUST_TARGET_SUBDIRS: Record<TomlMultiTargetKind, string> = {
  bin: 'src/bin',
  example: 'examples',
  test: 'tests',
  bench: 'benches',
};

const RUST_TARGET_KIND_PRIORITY: Record<RustTargetKind, number> = {
  lib: 0,
  bin: 1,
  example: 2,
  test: 3,
  bench: 4,
};

const DEFAULT_CARGO_MANIFEST: CargoManifestInfo = {
  isPackage: false,
  hasLibTable: false,
  autolib: true,
  explicitTargets: [],
  namedTargets: [],
  hasExplicitLibPath: false,
  autobins: true,
  autoexamples: true,
  autotests: true,
  autobenches: true,
};

function joinCargoPkgPath(pkgDir: string, rel: string): string {
  return pkgDir ? `${pkgDir}/${rel}` : rel;
}

function targetContainsSource(
  dir: string,
  rootFile: string | undefined,
  normSource: string,
): boolean {
  if (rootFile && rootFile === normSource) return true;
  if (dir === '') return true;
  return normSource === dir || normSource.startsWith(`${dir}/`);
}

const rustSingleFileTargetsCache = new WeakMap<ReadonlySet<string>, Map<string, string[]>>();

function getRustSingleFileTargetMap(files: ReadonlySet<string>): Map<string, string[]> {
  const cached = rustSingleFileTargetsCache.get(files);
  if (cached) return cached;
  const map = new Map<string, string[]>();
  for (const f of files) {
    if (!f.endsWith('.rs')) continue;
    const slash = f.lastIndexOf('/');
    const base = slash === -1 ? f : f.slice(slash + 1);
    if (base === 'mod.rs') continue;
    const dir = slash === -1 ? '' : f.slice(0, slash);
    let bucket = map.get(dir);
    if (!bucket) {
      bucket = [];
      map.set(dir, bucket);
    }
    bucket.push(f);
  }
  for (const bucket of map.values()) bucket.sort();
  rustSingleFileTargetsCache.set(files, map);
  return map;
}

function findSingleFileRustTargetsInDir(
  containerDir: string,
  ctx: WorkspaceResolveContext,
): string[] {
  const normDir = containerDir ? normalizePath(containerDir) : '';
  const found = new Set<string>();

  if (ctx.extraFiles) {
    for (const f of getRustSingleFileTargetMap(ctx.extraFiles).get(normDir) ?? []) {
      found.add(f);
    }
  }
  if (ctx.knownFiles) {
    for (const f of getRustSingleFileTargetMap(ctx.knownFiles).get(normDir) ?? []) {
      found.add(f);
    }
    return [...found].sort();
  }

  if (ctx.workspaceDir && normDir !== '..' && !normDir.startsWith('../')) {
    try {
      const absDir = normDir ? resolve(ctx.workspaceDir, normDir) : resolve(ctx.workspaceDir);
      for (const entry of readdirSync(absDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (entry.name.endsWith('.rs') && entry.name !== 'mod.rs') {
          found.add(normDir ? `${normDir}/${entry.name}` : entry.name);
        }
      }
    } catch {
      /* optional Cargo target directory */
    }
  }

  return [...found].sort();
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findRustCrateTarget(normSource: string, ctx: WorkspaceResolveContext): RustCrateTarget {
  const manifestHit = resolveCargoManifestForFile(normSource, ctx);
  let pkgDir: string;
  let manifest: CargoManifestInfo;

  if (manifestHit) {
    pkgDir = manifestHit.dir;
    manifest = manifestHit.manifest;
  } else {
    const srcIdx = normSource.lastIndexOf('/src/');
    if (srcIdx !== -1) {
      pkgDir = normSource.slice(0, srcIdx);
    } else if (normSource.startsWith('src/')) {
      pkgDir = '';
    } else {
      const dirMatch = normSource.match(/^(?:(.*)\/)?(examples|tests|benches)\/(.+)$/);
      if (!dirMatch) {
        return { dir: '' };
      }
      pkgDir = dirMatch[1] ?? '';
    }
    manifest = DEFAULT_CARGO_MANIFEST;
  }

  const relToPkg = pkgDir
    ? normSource.startsWith(`${pkgDir}/`)
      ? normSource.slice(pkgDir.length + 1)
      : normSource
    : normSource;

  if (manifest.isPackage && relToPkg === 'build.rs') {
    return { dir: pkgDir, rootFile: normSource };
  }

  const candidates: RustTargetCandidate[] = [];

  for (const target of manifest.explicitTargets) {
    if (targetContainsSource(target.dir, target.rootFile, normSource)) {
      candidates.push({
        dir: target.dir,
        rootFile: target.rootFile,
        kind: target.kind,
        explicit: true,
      });
    }
  }

  for (const named of manifest.namedTargets) {
    const sub = RUST_TARGET_SUBDIRS[named.kind];
    const multiDir = joinCargoPkgPath(pkgDir, `${sub}/${named.name}`);
    const multiMain = `${multiDir}/main.rs`;
    const singleFile = joinCargoPkgPath(pkgDir, `${sub}/${named.name}.rs`);
    const singleDir = joinCargoPkgPath(pkgDir, sub);

    if (normSource === multiMain || existsRepoFile(multiMain, ctx)) {
      if (targetContainsSource(multiDir, multiMain, normSource)) {
        candidates.push({ dir: multiDir, rootFile: multiMain, kind: named.kind, explicit: false });
      }
    } else if (normSource === singleFile || existsRepoFile(singleFile, ctx)) {
      if (targetContainsSource(singleDir, singleFile, normSource)) {
        candidates.push({
          dir: singleDir,
          rootFile: singleFile,
          kind: named.kind,
          explicit: false,
        });
      }
    } else if (
      named.kind === 'bin' &&
      manifest.packageName &&
      named.name === manifest.packageName
    ) {
      const srcDir = joinCargoPkgPath(pkgDir, 'src');
      const srcMain = `${srcDir}/main.rs`;
      if (
        (normSource === srcMain || existsRepoFile(srcMain, ctx)) &&
        targetContainsSource(srcDir, srcMain, normSource)
      ) {
        candidates.push({ dir: srcDir, rootFile: srcMain, kind: 'bin', explicit: false });
      }
    }
  }

  const hasRepoTree = Boolean(ctx.knownFiles || ctx.workspaceDir);
  const autoFamilies: Array<[TomlMultiTargetKind, string, boolean]> = [
    ['bin', 'src/bin', manifest.autobins],
    ['example', 'examples', manifest.autoexamples],
    ['test', 'tests', manifest.autotests],
    ['bench', 'benches', manifest.autobenches],
  ];

  for (const [kind, prefix, enabled] of autoFamilies) {
    if (!enabled) continue;
    const escapedPrefix = escapeRegExpLiteral(prefix);
    const singleMatch = relToPkg.match(new RegExp(`^${escapedPrefix}/([^/]+\\.rs)$`));
    if (singleMatch && singleMatch[1] !== 'mod.rs') {
      candidates.push({
        dir: joinCargoPkgPath(pkgDir, prefix),
        rootFile: normSource,
        kind,
        explicit: false,
      });
      continue;
    }

    const nestedMatch = relToPkg.match(new RegExp(`^${escapedPrefix}/([^/]+)/(.+)$`));
    if (!nestedMatch) continue;
    const targetName = nestedMatch[1]!;
    const rest = nestedMatch[2]!;
    const targetDir = joinCargoPkgPath(pkgDir, `${prefix}/${targetName}`);
    const targetMain = `${targetDir}/main.rs`;

    if (normSource === targetMain || existsRepoFile(targetMain, ctx)) {
      candidates.push({ dir: targetDir, rootFile: targetMain, kind, explicit: false });
    } else if (hasRepoTree) {
      const containerDir = joinCargoPkgPath(pkgDir, prefix);
      const singleFiles = findSingleFileRustTargetsInDir(containerDir, ctx);
      if (singleFiles.length === 1) {
        candidates.push({
          dir: containerDir,
          rootFile: singleFiles[0],
          kind,
          explicit: false,
        });
      } else if (singleFiles.length > 1) {
        candidates.push({ dir: containerDir, kind, explicit: false });
      }
    } else if (kind === 'bin' || rest.includes('/')) {
      candidates.push({ dir: targetDir, rootFile: targetMain, kind, explicit: false });
    } else {
      candidates.push({
        dir: joinCargoPkgPath(pkgDir, prefix),
        kind,
        explicit: false,
      });
    }
  }

  if (relToPkg.startsWith('src/')) {
    const srcDir = joinCargoPkgPath(pkgDir, 'src');
    const srcLib = `${srcDir}/lib.rs`;
    const srcMain = `${srcDir}/main.rs`;
    let addedSrcTarget = false;

    if (
      !manifest.hasExplicitLibPath &&
      (manifest.autolib || manifest.hasLibTable) &&
      (normSource === srcLib || existsRepoFile(srcLib, ctx))
    ) {
      candidates.push({ dir: srcDir, rootFile: srcLib, kind: 'lib', explicit: false });
      addedSrcTarget = true;
    }
    if (manifest.autobins && (normSource === srcMain || existsRepoFile(srcMain, ctx))) {
      candidates.push({ dir: srcDir, rootFile: srcMain, kind: 'bin', explicit: false });
      addedSrcTarget = true;
    }
    if (!addedSrcTarget) {
      candidates.push({ dir: srcDir, kind: 'lib', explicit: false });
    }
  }

  const exactMatch = candidates.find((c) => c.rootFile === normSource);
  if (exactMatch) {
    return { dir: exactMatch.dir, rootFile: exactMatch.rootFile };
  }

  if (candidates.length === 0) {
    return relToPkg.startsWith('src/') ? { dir: joinCargoPkgPath(pkgDir, 'src') } : { dir: pkgDir };
  }

  const depthOf = (dir: string): number => (dir ? dir.split('/').length : 0);
  let maxDepth = -1;
  for (const c of candidates) {
    const d = depthOf(c.dir);
    if (d > maxDepth) maxDepth = d;
  }
  let remaining = candidates.filter((c) => depthOf(c.dir) === maxDepth);

  let bestKindPriority = Number.POSITIVE_INFINITY;
  for (const c of remaining) {
    const p = RUST_TARGET_KIND_PRIORITY[c.kind];
    if (p < bestKindPriority) bestKindPriority = p;
  }
  remaining = remaining.filter((c) => RUST_TARGET_KIND_PRIORITY[c.kind] === bestKindPriority);

  if (remaining.some((c) => c.explicit)) {
    remaining = remaining.filter((c) => c.explicit);
  }

  const distinctRoots = new Set<string>();
  for (const c of remaining) {
    if (c.rootFile) distinctRoots.add(c.rootFile);
  }
  const chosenDir = remaining[0]!.dir;
  if (distinctRoots.size === 1) {
    const [onlyRoot] = distinctRoots;
    return { dir: chosenDir, rootFile: onlyRoot };
  }
  return { dir: chosenDir };
}

function findOwnRustLibTarget(
  normSource: string,
  ctx: WorkspaceResolveContext,
): { crateName: string; target: RustCrateTarget } | undefined {
  const manifestHit = resolveCargoManifestForFile(normSource, ctx);
  if (!manifestHit) return undefined;
  const { dir: pkgDir, manifest } = manifestHit;
  const rawName = manifest.libName ?? manifest.packageName;
  if (!rawName) return undefined;
  const crateName = rawName.trim().replace(/-/g, '_');
  if (!crateName) return undefined;

  const explicitLib = manifest.explicitTargets.find((t) => t.kind === 'lib');
  if (explicitLib) {
    return {
      crateName,
      target: { dir: explicitLib.dir, rootFile: explicitLib.rootFile },
    };
  }

  if (!manifest.autolib && !manifest.hasLibTable) {
    return undefined;
  }

  const defaultLibFile = joinCargoPkgPath(pkgDir, 'src/lib.rs');
  const defaultLibDir = joinCargoPkgPath(pkgDir, 'src');
  if (manifest.hasLibTable || existsRepoFile(defaultLibFile, ctx)) {
    return {
      crateName,
      target: { dir: defaultLibDir, rootFile: defaultLibFile },
    };
  }
  return undefined;
}

function resolveRustModulePath(
  joined: string,
  crateTarget: RustCrateTarget,
  ctx: WorkspaceResolveContext,
): string {
  const normJoined = normalizePath(joined);
  const normRoot = crateTarget.dir ? normalizePath(crateTarget.dir) : '';
  const normRootFile = crateTarget.rootFile ? normalizePath(crateTarget.rootFile) : undefined;
  const hasRepoTree = Boolean(ctx.knownFiles || ctx.workspaceDir);

  let candidate = normJoined;
  while (true) {
    if (normRoot && candidate !== normRoot && !candidate.startsWith(`${normRoot}/`)) {
      break;
    }
    if (candidate === normRoot) {
      // Without a full repo tree (`knownFiles`/`workspaceDir`), untouched
      // target submodules are absent from `extraFiles`; avoid collapsing
      // deeper paths onto a PR-touched/probed crate root file.
      if (hasRepoTree || normJoined === normRoot) {
        if (normRootFile && existsRepoFile(normRootFile, ctx)) return normRootFile;
        const libRs = normRoot ? `${normRoot}/lib.rs` : 'lib.rs';
        if (existsRepoFile(libRs, ctx)) return libRs;
        const mainRs = normRoot ? `${normRoot}/main.rs` : 'main.rs';
        if (existsRepoFile(mainRs, ctx)) return mainRs;
      }
      break;
    }
    if (candidate && candidate !== '.') {
      const rsFile = `${candidate}.rs`;
      if (existsRepoFile(rsFile, ctx)) return rsFile;
      const rsMod = `${candidate}/mod.rs`;
      if (existsRepoFile(rsMod, ctx)) return rsMod;
    }
    const slash = candidate.lastIndexOf('/');
    if (slash === -1) {
      if (normRoot === '' && candidate !== '') {
        candidate = '';
        continue;
      }
      break;
    }
    candidate = candidate.slice(0, slash);
  }

  return normJoined;
}

function rustLogicalModuleDir(normSource: string, crateTarget?: RustCrateTarget): string {
  // In Rust, `foo.rs` defines module `foo` (so child `mod bar;` lives at
  // `foo/bar.rs` or `foo/bar/mod.rs`), whereas crate roots (including custom
  // target entrypoints) and `mod.rs` correspond directly to their containing directory.
  if (crateTarget?.rootFile !== undefined && normSource === crateTarget.rootFile) {
    return posix.dirname(normSource);
  }
  const baseName = posix.basename(normSource);
  const isDirModule = baseName === 'mod.rs' || baseName === 'lib.rs' || baseName === 'main.rs';
  return isDirModule ? posix.dirname(normSource) : normSource.replace(/\.rs$/, '');
}

function existsCSharpTarget(candidate: string, ctx: WorkspaceResolveContext): string | undefined {
  if (existsRepoFile(`${candidate}.cs`, ctx)) return `${candidate}.cs`;
  if (existsRepoPrefix(candidate, ctx)) return candidate;
  return undefined;
}

function alignCSharpSpecCandidates(
  specSegs: readonly string[],
  dirSegs: readonly string[],
  pkgSegs: readonly string[],
): { candidates: string[]; fallbackPath?: string } {
  const candidates: string[] = [];
  let fallbackPath: string | undefined;

  // 1. SDK-style dotted project directory (e.g. `src/Acme.Domain/Order.cs` -> `src/Acme.Infrastructure`).
  for (let dirIdx = dirSegs.length - 1; dirIdx >= 0; dirIdx--) {
    const seg = dirSegs[dirIdx]!;
    if (!seg.includes('.')) continue;
    const maxSegs = Math.min(pkgSegs.length, seg.split('.').length);
    for (let m = maxSegs; m >= 2; m--) {
      if (pkgSegs.slice(0, m).join('.') !== seg) continue;
      if (pkgSegs[0] && specSegs[0] === pkgSegs[0]) {
        const dirPrefix = dirSegs.slice(0, dirIdx);
        const startCount = Math.min(m, specSegs.length);
        for (let sc = startCount; sc >= 2; sc--) {
          const mapped = [
            ...dirPrefix,
            specSegs.slice(0, sc).join('.'),
            ...specSegs.slice(sc),
          ].join('/');
          candidates.push(mapped);
          fallbackPath ??= mapped;
        }
      }
      return { candidates, fallbackPath };
    }
  }

  // 2. Nested directory layout sharing trailing segments with declared namespace
  // (e.g. `src/Domain/Order.cs` with `namespace Acme.Domain` -> `src/Infrastructure`).
  const maxOverlap = Math.min(pkgSegs.length, dirSegs.length);
  for (let k = maxOverlap; k >= 1; k--) {
    let matched = true;
    for (let i = 0; i < k; i++) {
      if (pkgSegs[pkgSegs.length - k + i] !== dirSegs[dirSegs.length - k + i]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    const nsPrefix = pkgSegs.slice(0, pkgSegs.length - k);
    const dirPrefix = dirSegs.slice(0, dirSegs.length - k);
    if (
      nsPrefix.length > 0 &&
      specSegs.length > nsPrefix.length &&
      nsPrefix.every((seg, idx) => specSegs[idx] === seg)
    ) {
      const mapped = [...dirPrefix, ...specSegs.slice(nsPrefix.length)].join('/');
      candidates.push(mapped);
      if (dirPrefix.length > 0) {
        fallbackPath = mapped;
      }
    }
    break;
  }

  return { candidates, fallbackPath };
}

function resolveCSharpImport(
  specifier: string,
  normSource: string,
  declaredPackage: string | undefined,
  ctx: WorkspaceResolveContext,
): { resolvedPath?: string; packageName?: string } {
  if (ctx.csharpNamespaces) {
    const exact = ctx.csharpNamespaces.get(specifier);
    if (exact) return { resolvedPath: exact };
  }

  const nsPath = specifier.replace(/\./g, '/');
  const directHit = existsCSharpTarget(nsPath, ctx);
  if (directHit) return { resolvedPath: directHit };

  let alignedFallback: string | undefined;
  let sameRoot = false;
  if (declaredPackage) {
    const pkgSegs = declaredPackage.split('.');
    const specSegs = specifier.split('.');
    const rootNs = pkgSegs[0];
    sameRoot = Boolean(
      rootNs && specSegs[0] === rootNs && rootNs !== 'System' && rootNs !== 'Microsoft',
    );

    const sourceDir = posix.dirname(normSource);
    const dirSegs = sourceDir === '.' ? [] : sourceDir.split('/');
    const aligned = alignCSharpSpecCandidates(specSegs, dirSegs, pkgSegs);
    for (const candidate of aligned.candidates) {
      const hit = existsCSharpTarget(candidate, ctx);
      if (hit) return { resolvedPath: hit };
    }
    if (sameRoot) {
      alignedFallback = aligned.fallbackPath;
    }
  }

  if (ctx.csharpNamespaces) {
    let prefix = specifier;
    while (prefix.includes('.')) {
      prefix = prefix.slice(0, prefix.lastIndexOf('.'));
      const parentMatch = ctx.csharpNamespaces.get(prefix);
      if (parentMatch) return { resolvedPath: parentMatch };
    }
  }

  if (sameRoot) {
    return { resolvedPath: alignedFallback ?? nsPath };
  }
  return { packageName: specifier };
}

/**
 * Resolve an {@link ExtractedImport} into either an internal repo-relative path
 * or an external package identifier.
 */
export function resolveImport(
  imp: ExtractedImport,
  sourceFilePath: string,
  ctx: WorkspaceResolveContext,
  fileMeta: FileImportMeta = {},
): ResolvedImport {
  const base: ResolvedImport = {
    specifier: imp.specifier,
    line: imp.line,
    snippet: imp.snippet,
    language: imp.language,
    ...(imp.isTypeOnly ? { isTypeOnly: true } : {}),
    ...(imp.isReExport ? { isReExport: true } : {}),
    ...(imp.isTestOnly ? { isTestOnly: true } : {}),
  };
  const normSource = normalizePath(sourceFilePath);

  switch (imp.language) {
    case 'typescript':
    case 'javascript': {
      if (imp.specifier.startsWith('./') || imp.specifier.startsWith('../')) {
        const joined = joinRelativePosix(normSource, imp.specifier);
        return { ...base, resolvedPath: resolveTsJsCandidate(joined, ctx) };
      }
      if (imp.specifier.startsWith('#')) {
        const pkgImports = resolvePackageImportsForFile(normSource, ctx);
        if (pkgImports) {
          const hit = resolvePackageHashImport(
            imp.specifier,
            pkgImports,
            (p) => existsRepoFile(p, ctx),
            (b) => resolveTsJsCandidate(b, ctx),
          );
          if (hit?.kind === 'file') return { ...base, resolvedPath: hit.path };
          if (hit?.kind === 'package') {
            if (ctx.nodeWorkspacePackages && ctx.nodeWorkspacePackages.size > 0) {
              const wsHit = resolveNodeWorkspaceSpecifier(
                hit.specifier,
                ctx.nodeWorkspacePackages,
                (p) => existsRepoFile(p, ctx),
                (b) => resolveTsJsCandidate(b, ctx),
              );
              if (wsHit) return { ...base, resolvedPath: wsHit };
            }
            return { ...base, packageName: extractNpmPackageName(hit.specifier) };
          }
        }
      }
      const tsconfig = resolveTsConfigForFile(normSource, ctx);
      if (tsconfig) {
        const aliased = matchTsConfigAlias(imp.specifier, tsconfig, ctx);
        if (aliased) return { ...base, resolvedPath: aliased };
      }
      if (ctx.nodeWorkspacePackages && ctx.nodeWorkspacePackages.size > 0) {
        const wsHit = resolveNodeWorkspaceSpecifier(
          imp.specifier,
          ctx.nodeWorkspacePackages,
          (p) => existsRepoFile(p, ctx),
          (b) => resolveTsJsCandidate(b, ctx),
        );
        if (wsHit) return { ...base, resolvedPath: wsHit };
      }
      return { ...base, packageName: extractNpmPackageName(imp.specifier) };
    }

    case 'go': {
      const resolvedPath = resolveGoImport(imp.specifier, normSource, ctx);
      if (resolvedPath !== undefined) {
        return { ...base, resolvedPath };
      }
      return { ...base, packageName: imp.specifier };
    }

    case 'dart': {
      if (imp.specifier.startsWith('dart:')) {
        return { ...base, packageName: imp.specifier };
      }
      if (imp.specifier.startsWith('package:')) {
        const rest = imp.specifier.slice('package:'.length);
        const slash = rest.indexOf('/');
        const pkg = slash === -1 ? rest : rest.slice(0, slash);
        const subpath = slash === -1 ? '' : rest.slice(slash + 1);
        const relLib = subpath ? `lib/${subpath}` : 'lib';
        const dartPubspec = resolveDartPubspecForFile(normSource, ctx);
        if (dartPubspec) {
          if (dartPubspec.info.name === pkg) {
            return {
              ...base,
              resolvedPath: normalizePath(
                dartPubspec.dir ? posix.join(dartPubspec.dir, relLib) : relLib,
              ),
            };
          }
          const pathDep = dartPubspec.info.pathDeps.find((d) => d.name === pkg);
          if (pathDep) {
            return {
              ...base,
              resolvedPath: normalizePath(pathDep.dir ? posix.join(pathDep.dir, relLib) : relLib),
            };
          }
        } else {
          const dartPkg = resolveDartPackageForFile(normSource, ctx);
          if (dartPkg && pkg === dartPkg.packageName) {
            return {
              ...base,
              resolvedPath: normalizePath(dartPkg.dir ? posix.join(dartPkg.dir, relLib) : relLib),
            };
          }
        }
        const wsPkgDir = ctx.dartWorkspacePackages?.get(pkg);
        if (wsPkgDir !== undefined) {
          return {
            ...base,
            resolvedPath: normalizePath(wsPkgDir ? posix.join(wsPkgDir, relLib) : relLib),
          };
        }
        return { ...base, packageName: pkg };
      }
      return { ...base, resolvedPath: joinRelativePosix(normSource, imp.specifier) };
    }

    case 'python': {
      return resolvePythonSubmodules(imp, normSource, ctx)[0]!;
    }

    case 'rust': {
      const crateTarget = findRustCrateTarget(normSource, ctx);
      const spec = imp.specifier
        .replace(/\s*::\s*/g, '::')
        .replace(/^::/, '')
        .trim();
      const fileModDir = rustLogicalModuleDir(normSource, crateTarget);
      const scopedModDir =
        imp.rustModuleScope && imp.rustModuleScope.length > 0
          ? fileModDir === '.'
            ? imp.rustModuleScope.join('/')
            : posix.join(fileModDir, ...imp.rustModuleScope)
          : fileModDir;

      if (spec.startsWith('mod:')) {
        const modName = spec.slice(4);
        let modFsDir = fileModDir;
        if (imp.rustModuleScope && imp.rustModuleScope.length > 0) {
          for (let i = 0; i < imp.rustModuleScope.length; i++) {
            const seg = imp.rustModuleScope[i]!;
            const inlinePath = imp.rustInlineModPaths?.[i]?.replace(/\\/g, '/').trim();
            if (inlinePath) {
              const attrBase = i === 0 ? posix.dirname(normSource) : modFsDir;
              const rebased = normalizePath(
                attrBase === '.' ? inlinePath : posix.join(attrBase, inlinePath),
              );
              modFsDir = rebased || '.';
            } else {
              modFsDir = modFsDir === '.' ? seg : posix.join(modFsDir, seg);
            }
          }
        }

        const explicitAttr = imp.rustModPath?.replace(/\\/g, '/').trim();
        if (explicitAttr) {
          const attrBase =
            imp.rustModuleScope && imp.rustModuleScope.length > 0
              ? modFsDir
              : posix.dirname(normSource);
          const resolvedExplicit = normalizePath(
            attrBase === '.' ? explicitAttr : posix.join(attrBase, explicitAttr),
          );
          return { ...base, resolvedPath: resolvedExplicit };
        }

        const direct = normalizePath(
          modFsDir === '.' ? `${modName}.rs` : `${modFsDir}/${modName}.rs`,
        );
        const nested = normalizePath(
          modFsDir === '.' ? `${modName}/mod.rs` : `${modFsDir}/${modName}/mod.rs`,
        );
        if (existsRepoFile(nested, ctx)) return { ...base, resolvedPath: nested };
        return { ...base, resolvedPath: direct };
      }
      if (spec.startsWith('crate::')) {
        const rel = spec.slice('crate::'.length).replace(/::/g, '/');
        const joined = normalizePath(crateTarget.dir ? `${crateTarget.dir}/${rel}` : rel);
        return {
          ...base,
          resolvedPath: resolveRustModulePath(joined, crateTarget, ctx),
        };
      }
      if (
        spec === 'self' ||
        spec === 'super' ||
        spec.startsWith('super::') ||
        spec.startsWith('self::')
      ) {
        // `self::` starts at the enclosing logical module (including inline
        // `mod` scopes) and each `super::` climbs one logical module level.
        let modDir = scopedModDir;
        let rest = spec;
        if (rest === 'self') {
          rest = '';
        } else if (rest.startsWith('self::')) {
          rest = rest.slice('self::'.length);
        }
        while (rest === 'super' || rest.startsWith('super::')) {
          rest = rest === 'super' ? '' : rest.slice('super::'.length);
          modDir = posix.dirname(modDir);
        }
        const rel = rest ? rest.replace(/::/g, '/') : '';
        const joined = normalizePath(
          rel ? (modDir === '.' ? rel : posix.join(modDir, rel)) : modDir,
        );
        return {
          ...base,
          resolvedPath: resolveRustModulePath(joined, crateTarget, ctx),
        };
      }
      const segments = spec.split('::');
      const crateName = (segments[0] ?? spec).trim();
      if (crateName) {
        const ownLib = findOwnRustLibTarget(normSource, ctx);
        const normalizedCrate = crateName.replace(/^r#/, '');
        if (ownLib && normalizedCrate === ownLib.crateName) {
          const rest = segments.slice(1).join('/');
          const joined = normalizePath(
            rest ? (ownLib.target.dir ? `${ownLib.target.dir}/${rest}` : rest) : ownLib.target.dir,
          );
          return {
            ...base,
            resolvedPath: resolveRustModulePath(joined, ownLib.target, ctx),
          };
        }
        const ownManifest = resolveCargoManifestForFile(normSource, ctx);
        const pathDep = ownManifest?.manifest.pathDeps?.find(
          (d) => d.crateName === normalizedCrate,
        );
        if (pathDep) {
          let depManifest = ctx.cargoManifestsByDir?.get(pathDep.depDir) ?? undefined;
          if (depManifest === undefined && ctx.workspaceDir) {
            const depRaw = readOptionalFile(
              ctx.workspaceDir,
              pathDep.depDir ? `${pathDep.depDir}/Cargo.toml` : 'Cargo.toml',
            );
            if (depRaw !== null) {
              depManifest = parseCargoManifest(depRaw, pathDep.depDir);
            }
          }
          const depLib = depManifest
            ? resolveRustLibTargetFromManifest(depManifest, pathDep.depDir, (p) =>
                existsRepoFile(p, ctx),
              )
            : undefined;
          const target: RustCrateTarget = depLib
            ? { dir: depLib.dir, rootFile: depLib.rootFile }
            : {
                dir: pathDep.depDir ? `${pathDep.depDir}/src` : 'src',
                rootFile: pathDep.depDir ? `${pathDep.depDir}/src/lib.rs` : 'src/lib.rs',
              };
          const rest = segments.slice(1).join('/');
          const joined = normalizePath(
            rest ? (target.dir ? `${target.dir}/${rest}` : rest) : target.dir,
          );
          return {
            ...base,
            resolvedPath: resolveRustModulePath(joined, target, ctx),
          };
        }
        const wsCrate = ctx.cargoWorkspaceCrates?.get(normalizedCrate);
        if (wsCrate) {
          const rest = segments.slice(1).join('/');
          const joined = normalizePath(
            rest ? (wsCrate.dir ? `${wsCrate.dir}/${rest}` : rest) : wsCrate.dir,
          );
          return {
            ...base,
            resolvedPath: resolveRustModulePath(joined, wsCrate, ctx),
          };
        }
        return { ...base, packageName: crateName };
      }
      return base;
    }

    case 'java':
    case 'kotlin': {
      const isWildcard = imp.specifier.endsWith('.*');
      const cleanSpec = imp.specifier.replace(/\.\*$/, '');
      const specPath = cleanSpec.replace(/\./g, '/');
      const sourceRoot = findJvmSourceRoot(normSource, fileMeta.declaredPackage);
      const prefix = sourceRoot ? `${sourceRoot}/` : '';

      if (!isWildcard && ctx.kotlinSymbols) {
        const exact = ctx.kotlinSymbols.get(cleanSpec);
        if (exact) return { ...base, resolvedPath: exact };
      }

      const exts = imp.language === 'java' ? ['java', 'kt', 'kts'] : ['kt', 'kts', 'java'];
      for (const ext of exts) {
        const candidate = `${prefix}${specPath}.${ext}`;
        if (existsRepoFile(candidate, ctx)) return { ...base, resolvedPath: candidate };
      }

      if (!isWildcard) {
        const crossRootFile = findJvmFileAcrossRoots(specPath, exts, ctx);
        if (crossRootFile) return { ...base, resolvedPath: crossRootFile };
      }

      if (!isWildcard && ctx.kotlinSymbols) {
        let symbolPrefix = cleanSpec;
        while (symbolPrefix.includes('.')) {
          symbolPrefix = symbolPrefix.slice(0, symbolPrefix.lastIndexOf('.'));
          const parentHit = ctx.kotlinSymbols.get(symbolPrefix);
          if (parentHit) return { ...base, resolvedPath: parentHit };
        }
      }

      if (!isWildcard && specPath.includes('/')) {
        let parentPath = specPath;
        while (parentPath.includes('/')) {
          parentPath = parentPath.slice(0, parentPath.lastIndexOf('/'));
          for (const ext of exts) {
            const candidate = `${prefix}${parentPath}.${ext}`;
            if (existsRepoFile(candidate, ctx)) return { ...base, resolvedPath: candidate };
          }
          const crossParent = findJvmFileAcrossRoots(parentPath, exts, ctx);
          if (crossParent) return { ...base, resolvedPath: crossParent };
        }
      }

      if (existsRepoPrefix(`${prefix}${specPath}`, ctx)) {
        return { ...base, resolvedPath: `${prefix}${specPath}` };
      }
      const crossPkgDirs = findJvmPackageDirsInTree(specPath, ctx);
      if (crossPkgDirs.length > 0) {
        return { ...base, resolvedPath: crossPkgDirs[0]! };
      }

      if (!isWildcard && specPath.includes('/')) {
        const lastSlash = specPath.lastIndexOf('/');
        const pkgPath = specPath.slice(0, lastSlash);
        const symName = specPath.slice(lastSlash + 1);
        const enclosingDirs = findJvmPackageDirsInTree(pkgPath, ctx);
        if (enclosingDirs.length > 0) {
          return { ...base, resolvedPath: `${enclosingDirs[0]!}/${symName}` };
        }
      }

      if (
        fileMeta.declaredPackage &&
        !KNOWN_EXTERNAL_JVM_PREFIXES.some((p) => cleanSpec.startsWith(p))
      ) {
        const pkgSegs = fileMeta.declaredPackage.split('.');
        const specSegs = cleanSpec.split('.');
        const sameRoot =
          pkgSegs.length >= 2 &&
          specSegs.length >= 2 &&
          pkgSegs[0] === specSegs[0] &&
          pkgSegs[1] === specSegs[1];
        if (sameRoot) {
          return { ...base, resolvedPath: `${prefix}${specPath}` };
        }
      }
      return { ...base, packageName: imp.specifier };
    }

    case 'csharp': {
      const resolved = resolveCSharpImport(
        imp.specifier,
        normSource,
        fileMeta.declaredPackage,
        ctx,
      );
      return { ...base, ...resolved };
    }
  }
}
