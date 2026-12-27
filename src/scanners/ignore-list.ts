/**
 * Suppression list loaded from `.vor/security-ignore.yml` (or whatever
 * path the user configured under `security.ignore_file`). Each entry targets a
 * specific class of scanner finding (CVE id, GHSA id, vulnerable package
 * range, or file+rule for secrets / SAST hits) and carries a required
 * justification plus optional expiry date.
 *
 * Failure mode: a malformed or missing ignore file MUST NOT crash the action.
 * `IgnoreList.load()` always returns a usable instance; parse failures degrade
 * to {@link IgnoreList.empty} with a logger.warn so the review still runs.
 *
 * Expired entries still match — `matches()` returns `expired: true` alongside
 * `ignored: true` so the runner can emit a notice annotation telling the
 * author their suppression is past its sell-by date.
 */
import { parse as parseYaml } from 'yaml';
import { satisfies as semverSatisfies, valid as semverValid } from 'semver';
import { z } from 'zod';
import { canonicalizePackageName } from './canonicalize.js';
import type { RepoFileReaderPort } from '../ports/source-control.js';
import { GitHubApiError } from '../util/errors.js';
import { logger } from '../util/logger.js';
import type { IgnoreList as IgnoreListContract, IgnoreMatchResult, ScanFinding } from './types.js';

/**
 * ISO date for the `expires` field. Accepts:
 *
 *   - Bare `YYYY-MM-DD` strings (yaml's default for unquoted dates).
 *   - RFC3339 datetime strings like `2026-12-31T23:59:59Z` or
 *     `2026-12-31T23:59:59+02:00`. yaml's default `core` schema keeps these
 *     as strings, so we extract the date portion in the user's original
 *     timezone via a leading-10-char slice — correct regardless of any
 *     timezone suffix the user wrote.
 *   - Explicit `!!timestamp` tagged values (which yaml parses as `Date`).
 *     The original timezone is LOST in the Date conversion (it's normalized
 *     to UTC), so we extract YYYY-MM-DD via UTC components. This can shift
 *     the calendar date by ±1 day if the user's wall-clock date and the
 *     UTC date differ (e.g. `!!timestamp 2026-12-31T23:59:59-08:00` →
 *     UTC instant 2027-01-01T07:59:59Z → date 2027-01-01). Users who care
 *     about a specific calendar date should use bare `YYYY-MM-DD` or a
 *     plain (untagged) RFC3339 string.
 */
const isoDateSchema = z
  .union([
    z
      .string()
      .regex(
        /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/,
        'expires must be ISO YYYY-MM-DD or RFC3339 datetime',
      ),
    z.date(),
  ])
  .transform((v) => {
    if (v instanceof Date) {
      // !!timestamp path: original TZ already lost. Use UTC components
      // explicitly so the docstring and code agree on the limitation.
      const y = v.getUTCFullYear();
      const m = String(v.getUTCMonth() + 1).padStart(2, '0');
      const d = String(v.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    // String path (the default): the date portion is the first 10 chars,
    // regardless of whether there's a timezone suffix.
    return v.slice(0, 10);
  });

const ghsaEntrySchema = z.object({
  ghsa_id: z.string().min(1),
  reason: z.string().min(1),
  expires: isoDateSchema.optional(),
});

const cveEntrySchema = z.object({
  cve_id: z.string().min(1),
  reason: z.string().min(1),
  expires: isoDateSchema.optional(),
});

const packageEntrySchema = z.object({
  package: z.object({
    name: z.string().min(1),
    ecosystem: z.string().min(1),
    version: z.string().min(1),
  }),
  reason: z.string().min(1),
  expires: isoDateSchema.optional(),
});

const fileRuleEntrySchema = z.object({
  file: z.string().min(1),
  rule: z.string().min(1),
  reason: z.string().min(1),
  expires: isoDateSchema.optional(),
});

/**
 * One ignore entry. Discriminated by which key is present; Zod's `union`
 * tries each variant in order. `ghsa_id` and `cve_id` are checked before the
 * package/file variants so a single entry with both a `ghsa_id` AND a stray
 * `package:` block still validates against the GHSA variant rather than
 * silently being interpreted as a package rule.
 */
const ignoreEntrySchema = z.union([
  ghsaEntrySchema,
  cveEntrySchema,
  packageEntrySchema,
  fileRuleEntrySchema,
]);

const ignoreFileSchema = z.object({
  entries: z.array(ignoreEntrySchema),
});

type IgnoreEntry = z.infer<typeof ignoreEntrySchema>;

function isGhsaEntry(e: IgnoreEntry): e is z.infer<typeof ghsaEntrySchema> {
  return 'ghsa_id' in e;
}
function isCveEntry(e: IgnoreEntry): e is z.infer<typeof cveEntrySchema> {
  return 'cve_id' in e;
}
function isPackageEntry(e: IgnoreEntry): e is z.infer<typeof packageEntrySchema> {
  return 'package' in e;
}
function isFileRuleEntry(e: IgnoreEntry): e is z.infer<typeof fileRuleEntrySchema> {
  return 'file' in e && 'rule' in e;
}

export interface IgnoreListLoadArgs {
  owner: string;
  repo: string;
  ref: string;
  path: string;
}

export class IgnoreList implements IgnoreListContract {
  private constructor(private readonly entries: readonly IgnoreEntry[]) {}

  /** Empty list — matches nothing. */
  static empty(): IgnoreList {
    return new IgnoreList([]);
  }

  /**
   * Parse and validate ignore-list YAML from an in-memory string. Degrades to
   * {@link IgnoreList.empty} with a warning on parse/schema failure.
   */
  static fromString(raw: string | null | undefined, sourceLabel = 'ignore file'): IgnoreList {
    if (raw == null || raw.trim().length === 0) {
      return IgnoreList.empty();
    }

    let parsed: unknown;
    try {
      parsed = parseYaml(raw);
    } catch (err) {
      void logger.warn(
        `Failed to parse ${sourceLabel}: ${(err as Error).message}. Treating as empty.`,
      );
      return IgnoreList.empty();
    }

    if (parsed == null || typeof parsed !== 'object') {
      void logger.warn(`${sourceLabel} did not parse to an object. Treating as empty.`);
      return IgnoreList.empty();
    }

    const result = ignoreFileSchema.safeParse(parsed);
    if (!result.success) {
      const detail = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      void logger.warn(`${sourceLabel} validation failed: ${detail}. Treating as empty.`);
      return IgnoreList.empty();
    }

    return new IgnoreList(result.data.entries);
  }

  /**
   * Load the ignore file from the PR HEAD via {@link RepoFileReaderPort}. Any failure
   * (missing file, malformed YAML, schema violation) degrades to
   * {@link IgnoreList.empty} with a logger entry. We never throw — a typo in
   * the security file should NOT block a code review.
   */
  static async load(reader: RepoFileReaderPort, args: IgnoreListLoadArgs): Promise<IgnoreList> {
    let raw: string | null;
    try {
      raw = await reader.read({
        owner: args.owner,
        repo: args.repo,
        path: args.path,
        ref: args.ref,
      });
    } catch (err) {
      const status =
        err instanceof GitHubApiError && err.status != null ? ` (status ${err.status})` : '';
      void logger.warn(
        `Failed to read ignore file ${args.path}@${args.ref}${status}: ${(err as Error).message}. Treating as empty.`,
      );
      return IgnoreList.empty();
    }

    if (raw == null || raw.trim().length === 0) {
      void logger.debug(`No ignore file at ${args.path}@${args.ref}; using empty list.`);
      return IgnoreList.empty();
    }

    return IgnoreList.fromString(raw, `Ignore file ${args.path}`);
  }

  matches(finding: ScanFinding): IgnoreMatchResult {
    for (const entry of this.entries) {
      if (entryMatches(entry, finding)) {
        const expired = isExpired(entry.expires);
        return { ignored: true, expired, reason: entry.reason };
      }
    }
    return { ignored: false };
  }
}

/**
 * Match an ignore entry against a scanner finding. Each branch is tied to one
 * shape of {@link ScanEvidence}: CVE evidence drives ghsa/cve/package entries,
 * while file+rule entries match across any scanner kind (secrets, SAST, etc.)
 * via `finding.file_path` + `finding.rule_id`.
 */
function entryMatches(entry: IgnoreEntry, finding: ScanFinding): boolean {
  if (isGhsaEntry(entry)) {
    return finding.evidence.kind === 'cve' && finding.evidence.ghsa_id === entry.ghsa_id;
  }
  if (isCveEntry(entry)) {
    return finding.evidence.kind === 'cve' && finding.evidence.cve_id === entry.cve_id;
  }
  if (isPackageEntry(entry)) {
    if (finding.evidence.kind !== 'cve') return false;
    if (finding.evidence.ecosystem !== entry.package.ecosystem) return false;
    // npm and PyPI normalize package names case-insensitively at the registry:
    // `React@16.5.0` and `react@16.5.0` are the same dep. Lockfiles publish
    // lowercase but humans typing entries don't necessarily, so we normalize
    // both sides for those ecosystems before comparing. Other ecosystems
    // (Maven, etc.) keep case-sensitive matching.
    if (
      normalizePackageName(entry.package.name, entry.package.ecosystem) !==
      normalizePackageName(finding.evidence.package, finding.evidence.ecosystem)
    ) {
      return false;
    }
    return packageInRange(
      finding.evidence.affected_version,
      entry.package.version,
      entry.package.ecosystem,
    );
  }
  if (isFileRuleEntry(entry)) {
    // v1: exact path match only. Globs (e.g. minimatch) are intentionally
    // deferred — see Task 3 spec. If/when we need patterns like
    // `src/legacy/**` we'll add minimatch as a dep and update this branch.
    return finding.file_path === entry.file && finding.rule_id === entry.rule;
  }
  return false;
}

/**
 * Normalize a package name to match registry behavior. Delegates to the
 * shared per-ecosystem canonicalizer so npm (lowercase) and PyPI (full
 * PEP 503: lowercase + `_`/`.`/`-` collapsed) agree with the rules
 * dependency-cve uses for OSV name comparison.
 */
function normalizePackageName(name: string, ecosystem: string): string {
  return canonicalizePackageName(name, ecosystem);
}

/**
 * Check whether `version` falls inside `range` for a given ecosystem.
 *
 * Most ecosystems (npm, Maven, etc.) use semver-shaped versions, so we try
 * `semver.satisfies` first. PyPI is the exception: PEP 440 allows shapes
 * the `semver` package can't parse (e.g. `2.0rc1`, `1.0.post1`, `2.0a3`).
 * Without a fallback, an ignore entry written for one of those versions
 * never matches even though the user typed it correctly.
 *
 * v1-minimal fix for the PyPI gap: after semver fails, fall back to
 * exact-string match (trim-equality on both sides). Common PEP 440
 * versions that DO happen to be valid semver (`1.0.0`, `4.17.20`) still
 * take the fast path, so semver ranges like `>=1.0.0` keep working for
 * PyPI. Full PEP 440 range parsing (`~=1.4`, etc.) is deferred to a v2
 * pass — see Codex P2 on PR #8.
 *
 * Returns false (no match) rather than throwing on invalid input — a bad
 * version string in scanner output or a bad range in the ignore file
 * should never block other entries from matching.
 */
function packageInRange(version: string, range: string, ecosystem: string): boolean {
  // Fast path: a valid semver `version` against the configured range. This
  // covers the common-case PEP 440 X.Y.Z shape too.
  if (semverValid(version) != null) {
    try {
      return semverSatisfies(version, range);
    } catch {
      // The range itself isn't valid semver — fall through to the fallback.
    }
  }
  // PyPI fallback: exact-string match so users can at least pin specific
  // PEP 440 versions like `2.0rc1` or `1.0.post1`. Restricted to PyPI so
  // other ecosystems keep their semver-only behavior.
  if (ecosystem === 'PyPI') {
    return version.trim() === range.trim();
  }
  return false;
}

/**
 * Notice emitted when a finding is suppressed by an ignore entry whose
 * `expires` date has passed. The finding stays suppressed (we don't want a
 * stale date to suddenly surface a wall of old findings), but the author is
 * told the entry needs a refresh. Centralized so the wording stays identical
 * across every scanner that honors the ignore list — `scanner` is the prefix
 * each one passes (its own name / label).
 */
export function expiredIgnoreNotice(
  scanner: string,
  finding: Pick<ScanFinding, 'rule_id' | 'file_path' | 'line'>,
  match: Pick<IgnoreMatchResult, 'reason'>,
): string {
  return (
    `${scanner}: ignore entry for ${finding.rule_id} ` +
    `(${finding.file_path}:${finding.line}) is expired; finding still ` +
    `suppressed but will need refresh. Reason: ${match.reason ?? '(no reason)'}`
  );
}

/**
 * `expires` is ISO YYYY-MM-DD (timezone-naive). We compare against the
 * current calendar date in UTC: an entry expiring 2026-12-31 still suppresses
 * findings up through 2026-12-31 UTC, and becomes "expired" on 2027-01-01.
 */
function isExpired(expires: string | undefined): boolean {
  if (expires == null) return false;
  const today = new Date().toISOString().slice(0, 10);
  // Lexicographic compare is correct for YYYY-MM-DD strings.
  return expires < today;
}
