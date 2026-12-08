/**
 * Deterministic offline OSV.dev HTTP stub for the dependency-CVE evaluation cases.
 *
 * Wraps `globalThis.fetch` only for the duration of `withStubbedOsvFetch()` and
 * restores the original `fetch` in `finally`. Any unexpected external URL
 * during offline evaluation throws immediately so offline accuracy runs can
 * never silently depend on live network access.
 */
import type { OsvQuery, OsvVuln } from '../../src/scanners/osv-client.js';

interface StubCatalogEntry {
  ecosystem: string;
  name: string;
  vulnerableVersion: string;
  vuln: OsvVuln;
}

const STUB_CATALOG: readonly StubCatalogEntry[] = [
  {
    ecosystem: 'npm',
    name: 'lodash',
    vulnerableVersion: '4.17.15',
    vuln: {
      id: 'GHSA-35jh-r3h4-6jhm',
      aliases: ['CVE-2021-23337'],
      summary: 'Command injection in lodash',
      details: 'Command injection vulnerability in lodash prior to 4.17.21.',
      database_specific: { severity: 'CRITICAL' },
      affected: [
        {
          package: { ecosystem: 'npm', name: 'lodash' },
          ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }],
        },
      ],
    },
  },
  {
    ecosystem: 'npm',
    name: 'lodash',
    vulnerableVersion: '4.17.20',
    vuln: {
      id: 'GHSA-35jh-r3h4-6jhm',
      aliases: ['CVE-2021-23337'],
      summary: 'Command injection in lodash',
      details: 'Command injection vulnerability in lodash prior to 4.17.21.',
      database_specific: { severity: 'CRITICAL' },
      affected: [
        {
          package: { ecosystem: 'npm', name: 'lodash' },
          ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }],
        },
      ],
    },
  },
  {
    ecosystem: 'PyPI',
    name: 'requests',
    vulnerableVersion: '2.5.0',
    vuln: {
      id: 'GHSA-x84v-xcm2-53pg',
      aliases: ['CVE-2018-18074'],
      summary: 'Authorization header leak on redirect in requests',
      details: 'Requests sends sensitive headers across HTTP redirects prior to 2.20.0.',
      database_specific: { severity: 'CRITICAL' },
      affected: [
        {
          package: { ecosystem: 'PyPI', name: 'requests' },
          ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '2.31.0' }] }],
        },
      ],
    },
  },
  {
    ecosystem: 'PyPI',
    name: 'requests',
    vulnerableVersion: '2.28.0',
    vuln: {
      id: 'GHSA-j8r2-6x86-q33q',
      aliases: ['CVE-2023-32681'],
      summary: 'Unintended leak of Proxy-Authorization header in requests',
      details: 'Requests leaks Proxy-Authorization headers to destination servers before 2.31.0.',
      database_specific: { severity: 'CRITICAL' },
      affected: [
        {
          package: { ecosystem: 'PyPI', name: 'requests' },
          ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '2.3.0' }, { fixed: '2.31.0' }] }],
        },
      ],
    },
  },
  {
    ecosystem: 'PyPI',
    name: 'urllib3',
    vulnerableVersion: '1.26.4',
    vuln: {
      id: 'GHSA-q2q7-5pp4-w6pg',
      aliases: ['CVE-2021-33503'],
      summary: 'ReDoS in urllib3 authority parsing',
      details: 'Catastrophic backtracking in urllib3 URL authority parsing prior to 1.26.5.',
      database_specific: { severity: 'CRITICAL' },
      affected: [
        {
          package: { ecosystem: 'PyPI', name: 'urllib3' },
          ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '1.26.0' }, { fixed: '1.26.5' }] }],
        },
      ],
    },
  },
  {
    ecosystem: 'Go',
    name: 'github.com/gin-gonic/gin',
    vulnerableVersion: '1.6.3',
    vuln: {
      id: 'GO-2021-0113',
      aliases: ['CVE-2020-28483'],
      summary: 'Header spoofing via ClientIP in gin',
      details: 'Improper X-Forwarded-For trust default in github.com/gin-gonic/gin before 1.7.0.',
      database_specific: { severity: 'CRITICAL' },
      affected: [
        {
          package: { ecosystem: 'Go', name: 'github.com/gin-gonic/gin' },
          ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.7.0' }] }],
        },
      ],
    },
  },
  {
    ecosystem: 'crates.io',
    name: 'regex',
    vulnerableVersion: '1.5.4',
    vuln: {
      id: 'RUSTSEC-2022-0013',
      aliases: ['CVE-2022-24713'],
      summary: 'Denial of service via crafted regex compilation',
      details:
        'Arbitrary control over untrusted regexes can trigger memory exhaustion before 1.5.5.',
      database_specific: { severity: 'CRITICAL' },
      affected: [
        {
          package: { ecosystem: 'crates.io', name: 'regex' },
          ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.5.5' }] }],
        },
      ],
    },
  },
];

const VULN_BY_ID = new Map<string, OsvVuln>(STUB_CATALOG.map((e) => [e.vuln.id, e.vuln]));

function lookupBatchHits(query: OsvQuery): { vulns?: Array<{ id: string; modified: string }> } {
  const pkgName = query.package.name.toLowerCase();
  const hits = STUB_CATALOG.filter(
    (entry) =>
      entry.ecosystem === query.package.ecosystem &&
      entry.name.toLowerCase() === pkgName &&
      entry.vulnerableVersion === query.version,
  );
  if (hits.length === 0) return {};
  return {
    vulns: hits.map((h) => ({ id: h.vuln.id, modified: '2026-01-01T00:00:00Z' })),
  };
}

/**
 * Run `fn` with `globalThis.fetch` stubbed to answer OSV.dev API calls from
 * `STUB_CATALOG`. Throws on any unexpected network target so offline runs are hermetic.
 */
export async function withStubbedOsvFetch<T>(fn: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://api.osv.dev/v1/querybatch') {
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      const parsed = JSON.parse(rawBody) as { queries?: OsvQuery[] };
      const results = (parsed.queries ?? []).map(lookupBatchHits);
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const vulnPrefix = 'https://api.osv.dev/v1/vulns/';
    if (url.startsWith(vulnPrefix)) {
      const id = decodeURIComponent(url.slice(vulnPrefix.length));
      const vuln = VULN_BY_ID.get(id);
      if (!vuln) {
        return new Response(JSON.stringify({ message: `Unknown stub vuln ${id}` }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(vuln), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`osv-stub: unexpected offline network request to ${url}`);
  }) as typeof fetch;

  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}
