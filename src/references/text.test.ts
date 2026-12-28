import { describe, expect, it } from 'vitest';
import {
  extractDocumentHeadings,
  extractDocumentSections,
  isLikelyBinary,
  normalizeDocumentText,
  parseYamlFrontmatter,
  truncateUtf8Bytes,
} from './text.js';

describe('normalizeDocumentText', () => {
  it('converts HTML pages to clean markdown-like text and strips chrome', () => {
    const html = `<!DOCTYPE html><html><head><script>alert(1)</script><style>body{}</style></head>
      <body>
        <nav><a href="/">Home</a></nav>
        <h1>API &amp; Security Standards</h1>
        <p>Use <code>zod</code> for input validation.</p>
        <ul><li>Never trust client IDs</li><li>Log errors &#x2014; not tokens</li></ul>
        <pre><code>const ok = true;</code></pre>
        <footer>Copyright</footer>
      </body></html>`;
    const text = normalizeDocumentText(html, 'text/html; charset=utf-8');
    expect(text).toContain('# API & Security Standards');
    expect(text).toContain('Use `zod` for input validation.');
    expect(text).toContain('- Never trust client IDs');
    expect(text).toContain('const ok = true;');
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('Home');
    expect(text).not.toContain('Copyright');
  });

  it('strips inline and nested svg without letting inner tags unbalance outer nav/footer chrome', () => {
    const nestedNavInSvg = '<nav><svg><nav>icon</nav></svg>Menu</nav><p>Body</p>';
    expect(normalizeDocumentText(nestedNavInSvg, 'text/html')).toBe('Body');

    const nestedSvg = '<svg><svg><path/></svg><text>leak</text></svg><p>Body</p>';
    expect(normalizeDocumentText(nestedSvg, 'text/html')).toBe('Body');

    const selfClosingSvg = '<nav><svg width="16" />Menu</nav><p>Body</p>';
    expect(normalizeDocumentText(selfClosingSvg, 'text/html')).toBe('Body');
  });

  it('normalizes CRLF and collapses excessive blank lines in markdown', () => {
    const md = '# Title\r\n\r\n\r\n\r\nBody line   \r\n';
    expect(normalizeDocumentText(md)).toBe('# Title\n\nBody line');
  });

  it('preserves out-of-range numeric HTML entities without throwing RangeError', () => {
    const html = '<p>Valid &#x2014; &#65; invalid &#x110000; and &#9999999;.</p>';
    const text = normalizeDocumentText(html, 'text/html');
    expect(text).toContain('Valid — A invalid &#x110000; and &#9999999;.');
  });

  it('preserves escaped generics and markup inside code, headings, and list items', () => {
    const html =
      '<html><p>Use <code>Map&lt;string, User&gt;</code> and &amp;lt;tag&amp;gt;.</p>' +
      '<pre><code>&lt;div class="x"&gt;hi&lt;/div&gt;</code></pre>' +
      '<h2>Generic &lt;T&gt; &amp;amp; <code>Array&lt;string&gt;</code></h2>' +
      '<ul><li>Use <code>Result&lt;T, E&gt;</code></li></ul></html>';
    const text = normalizeDocumentText(html, 'text/html');
    expect(text).toContain('Use `Map<string, User>` and &lt;tag&gt;.');
    expect(text).toContain('```\n<div class="x">hi</div>\n```');
    expect(text).toContain('## Generic <T> &amp; `Array<string>`');
    expect(text).toContain('- Use `Result<T, E>`');
  });

  it('handles adversarial unclosed HTML tags in linear time', () => {
    const startStack = Date.now();
    const stackMalicious = `${'<nav>'.repeat(50_000)}<p>Safe content</p>`;
    expect(normalizeDocumentText(stackMalicious, 'text/html')).toBe('Safe content');
    expect(Date.now() - startStack).toBeLessThan(1000);

    const startRaw = Date.now();
    const rawMalicious = `${'<script>'.repeat(50_000)}<p>Unreachable</p>`;
    expect(normalizeDocumentText(rawMalicious, 'text/html')).toBe('');
    expect(Date.now() - startRaw).toBeLessThan(1000);
  });

  it('preserves slice alignment when HTML contains expanding non-ASCII uppercase chars and self-closing chrome tags', () => {
    const unicodeHtml = '\u0130<script>bad()</script><h2>Heading</h2><p>Body</p>';
    const unicodeText = normalizeDocumentText(unicodeHtml, 'text/html');
    expect(unicodeText).toContain('\u0130');
    expect(unicodeText).toContain('## Heading');
    expect(unicodeText).toContain('Body');
    expect(unicodeText).not.toContain('bad()');

    const selfClosing = '<svg class="icon"/><p>Keep me</p><svg>drop</svg>';
    expect(normalizeDocumentText(selfClosing, 'text/html')).toBe('Keep me');
  });

  it('handles nested and unbalanced HTML elements in linear time without dropping outer content', () => {
    const nestedPre = '<pre><pre>inner</pre>outer</pre>';
    const preOut = normalizeDocumentText(nestedPre, 'text/html');
    expect(preOut).toContain('inner');
    expect(preOut).toContain('outer');

    const nestedNav = '<nav><nav>a</nav>b</nav><p>Visible</p>';
    const navOut = normalizeDocumentText(nestedNav, 'text/html');
    expect(navOut).toBe('Visible');

    const unbalanced = '<pre><pre>only-one</pre>after';
    const unbalancedOut = normalizeDocumentText(unbalanced, 'text/html');
    expect(unbalancedOut).toContain('only-one');
    expect(unbalancedOut).toContain('after');

    const scriptStr = '<script>const x = "<script>";</script><p>keep</p>';
    expect(normalizeDocumentText(scriptStr, 'text/html')).toBe('keep');

    // Unclosed raw/opaque tags strip trailing malicious content rather than leaking it to EOF.
    expect(normalizeDocumentText('<p>keep</p><script>alert(1)', 'text/html')).toBe('keep');
    expect(normalizeDocumentText('<p>keep</p><style>body{color:red}', 'text/html')).toBe('keep');
    expect(normalizeDocumentText('<p>keep</p><svg><text>ignored', 'text/html')).toBe('keep');
    expect(normalizeDocumentText('<p>keep</p><script src="x"', 'text/html')).toBe('keep');
    expect(
      normalizeDocumentText(
        '<noscript><meta http-equiv="refresh" content="0"><nav>unbalanced</noscript><p>keep</p>',
        'text/html',
      ),
    ).toBe('keep');
    expect(normalizeDocumentText('<p>keep</p><noscript><p>fallback', 'text/html')).toBe('keep');

    // Hyphenated custom-element tags (<nav-bar>) must not be misread as <nav> and stripped.
    expect(normalizeDocumentText('<nav-bar><p>Keep content</p></nav-bar>', 'text/html')).toBe(
      'Keep content',
    );

    // Commented-out <script>, quoted `>` in attributes, <head>/<template>, <table> cells, and <pre> inside <li>.
    const complexHtml = [
      '<html><head><title>Meta Title</title></head><body>',
      '<!-- legacy <script> never closed -->',
      '<template><p>Hidden template</p></template>',
      '<p><a title="a > b" href="/guide">Link text</a></p>',
      '<table><tr><th>Status</th><th>Result</th></tr><tr><td>200</td><td>OK</td></tr></table>',
      '<ul><li>Config example:<pre><code>line 1\n  line 2</code></pre></li></ul>',
      '</body></html>',
    ].join('');
    const complexOut = normalizeDocumentText(complexHtml, 'text/html');
    expect(complexOut).not.toContain('Meta Title');
    expect(complexOut).not.toContain('Hidden template');
    expect(complexOut).not.toContain('" href=');
    expect(complexOut).toContain('Link text');
    expect(complexOut).toContain('| Status | Result |');
    expect(complexOut).toContain('| 200 | OK |');
    expect(complexOut).toContain('- Config example:');
    expect(complexOut).toContain('line 1\n  line 2');

    // Table rows omitting optional </td>/</th> end tags must retain all cells.
    const unclosedCells = normalizeDocumentText(
      '<table><tr><td>Require TLS<td>Never log tokens</tr></table>',
      'text/html',
    );
    expect(unclosedCells).toBe('| Require TLS | Never log tokens |');

    // Literal `<!--` inside raw-text <script> must not swallow subsequent document content.
    expect(
      normalizeDocumentText(
        '<script>const marker = "<!--";</script><p>Require authentication</p>',
        'text/html',
      ),
    ).toBe('Require authentication');

    // Table cells with <br> / adjacent block elements must keep word boundaries.
    expect(
      normalizeDocumentText(
        '<table><tr><td>Use TLS<br>Disable HTTP</td><td><p>First</p><p>Second</p></td></tr></table>',
        'text/html',
      ),
    ).toBe('| Use TLS Disable HTTP | First Second |');
  });
});

describe('extractDocumentHeadings & parseYamlFrontmatter', () => {
  it('extracts frontmatter title and strips frontmatter comments from headings', () => {
    const md = [
      '---',
      '# yaml comment should not be a heading',
      'title: "Use Postgres Ledger"',
      '---',
      '## Context',
      '### Decision',
    ].join('\n');
    const parsed = parseYamlFrontmatter(md);
    expect(parsed.title).toBe('Use Postgres Ledger');
    expect(extractDocumentHeadings(md)).toEqual(['Context', 'Decision']);
  });

  it('extracts h1-h3 headings while ignoring fenced code comments', () => {
    const md = [
      '# Architecture ADR',
      '```bash',
      '# shell comment ignored',
      '```',
      '~~~python',
      '# tilde fence comment ignored',
      '```',
      '# still inside tilde fence',
      '~~~',
      '````markdown',
      '```',
      '# still inside 4-backtick fence',
      '````',
      '## Context',
      '### Decision',
      '#### Too deep',
    ].join('\n');
    expect(extractDocumentHeadings(md)).toEqual(['Architecture ADR', 'Context', 'Decision']);
  });
});

describe('isLikelyBinary & truncateUtf8Bytes', () => {
  it('detects NUL bytes as binary', () => {
    expect(isLikelyBinary(Buffer.from([0x61, 0x00, 0x62]))).toBe(true);
    expect(isLikelyBinary('plain text')).toBe(false);
  });

  it('truncates cleanly on UTF-8 boundaries within maxBytes', () => {
    const src = 'a'.repeat(50) + '\n' + 'é'.repeat(40);
    const res = truncateUtf8Bytes(src, 90);
    expect(res.truncated).toBe(true);
    expect(Buffer.byteLength(res.content, 'utf-8')).toBeLessThanOrEqual(90);
    expect(res.content).toContain('(truncated at 90 bytes)');
  });

  it('never exceeds maxBytes when budget is zero or smaller than the truncation notice', () => {
    expect(truncateUtf8Bytes('a'.repeat(50), 10)).toEqual({ content: '', truncated: true });
    expect(truncateUtf8Bytes('abc', 0)).toEqual({ content: '', truncated: true });
    expect(truncateUtf8Bytes('', 0)).toEqual({ content: '', truncated: false });
    // maxBytes=31 leaves a 2-byte budget after the 29-byte notice, rewinding to 0 before the 4-byte scalar.
    expect(truncateUtf8Bytes(`\u{1D11E}${'a'.repeat(40)}`, 31)).toEqual({
      content: '',
      truncated: true,
    });
  });
});

describe('parseYamlFrontmatter applies_to & extractDocumentSections', () => {
  it('parses applies_to in scalar, flow-list, and multiline YAML formats with bodyStartLine', () => {
    const scalar = parseYamlFrontmatter(
      '---\ntitle: Auth Guide\napplies_to: "src/auth/**"\n---\n# Body\n',
    );
    expect(scalar.title).toBe('Auth Guide');
    expect(scalar.applies_to).toEqual(['src/auth/**']);
    expect(scalar.bodyStartLine).toBe(5);
    expect(scalar.body).toBe('# Body\n');

    const flow = parseYamlFrontmatter(
      "---\napplies_to: [src/api/**, 'src/routes/**']\n---\nLine 1",
    );
    expect(flow.applies_to).toEqual(['src/api/**', 'src/routes/**']);
    expect(flow.bodyStartLine).toBe(4);

    const multi = parseYamlFrontmatter(
      '---\napplies_to:\n  - "db/**" # database migrations\n  - migrations/**\n---\nSQL',
    );
    expect(multi.applies_to).toEqual(['db/**', 'migrations/**']);
    expect(multi.bodyStartLine).toBe(6);

    // Quoted brace globs contain inner commas that must not split the pattern.
    const brace = parseYamlFrontmatter(
      '---\napplies_to: ["src/{api,db}/**"] # scope comment\n---\nBody',
    );
    expect(brace.applies_to).toEqual(['src/{api,db}/**']);
    expect(brace.bodyStartLine).toBe(4);
  });

  it('extracts Markdown H1-H4 line ranges while skipping frontmatter and fenced blocks', () => {
    const md = [
      '---',
      'title: Standards',
      'applies_to: ["src/**"]',
      '---',
      '# Overview',
      'Intro paragraph.',
      '## Auth',
      '```yaml',
      'openapi: 3.1.0',
      '# Not a heading',
      '```',
      '#### Deep Subsection',
      'Details.',
      '## Caching',
      'More details.',
    ].join('\n');

    const sections = extractDocumentSections(md, 'docs/standards.md');
    expect(sections).toEqual([
      { level: 1, title: 'Overview', start_line: 5, end_line: 15 },
      { level: 2, title: 'Auth', start_line: 7, end_line: 13 },
      { level: 4, title: 'Deep Subsection', start_line: 12, end_line: 13 },
      { level: 2, title: 'Caching', start_line: 14, end_line: 15 },
    ]);
  });

  it('detects extensionless API documents after comments and blank lines', () => {
    const spec = '# API\n \n# Summary\n\nopenapi: 3.1.0\npaths:\n  /orders: {}';
    expect(extractDocumentSections(spec)).toEqual([
      { level: 1, title: 'openapi', start_line: 5, end_line: 5 },
      { level: 1, title: 'paths', start_line: 6, end_line: 7 },
      { level: 2, title: '/orders', start_line: 7, end_line: 7 },
    ]);
    expect(extractDocumentSections(spec, 'notes.md')[0]?.title).toBe('API');
    expect(extractDocumentSections('# Memo\nIntro\nopenapi: example')[0]?.title).toBe('Memo');
  });

  it('extracts top-level keys and OpenAPI paths from JSON and YAML specs', () => {
    const json = [
      '{',
      '  "openapi": "3.1.0",',
      '  "paths": {',
      '    "/users": {',
      '      "get": {}',
      '    },',
      '    "/orders": {',
      '      "post": {}',
      '    }',
      '  },',
      '  "components": {}',
      '}',
    ].join('\n');

    expect(extractDocumentSections(json, 'openapi.json')).toEqual([
      { level: 1, title: 'openapi', start_line: 2, end_line: 2 },
      { level: 1, title: 'paths', start_line: 3, end_line: 10 },
      { level: 2, title: '/users', start_line: 4, end_line: 6 },
      { level: 2, title: '/orders', start_line: 7, end_line: 10 },
      { level: 1, title: 'components', start_line: 11, end_line: 12 },
    ]);

    const yaml = [
      '---',
      'openapi: 3.1.0',
      'info:',
      '  title: Orders API',
      'paths:',
      '  /health:',
      '    get: {}',
      '  "/v1/payments":',
      '    post: {}',
      'components:',
      '  schemas: {}',
    ].join('\n');

    expect(extractDocumentSections(yaml, 'spec.yaml')).toEqual([
      { level: 1, title: 'openapi', start_line: 2, end_line: 2 },
      { level: 1, title: 'info', start_line: 3, end_line: 4 },
      { level: 1, title: 'paths', start_line: 5, end_line: 9 },
      { level: 2, title: '/health', start_line: 6, end_line: 7 },
      { level: 2, title: '/v1/payments', start_line: 8, end_line: 9 },
      { level: 1, title: 'components', start_line: 10, end_line: 11 },
    ]);
  });
});
