import { describe, expect, it } from 'vitest';
import { formatRelativeTime, renderMarkdown } from './markdown.js';

describe('renderMarkdown', () => {
  it('escapes raw HTML and rejects unsafe link protocols', () => {
    const html = renderMarkdown(
      [
        '<script>alert("xss")</script>',
        '<img src=x onerror=alert(1)>',
        '[evil](javascript:alert(1)) [data](data:text/html,hi) [safe](https://example.com)',
      ].join('\n'),
    );

    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noreferrer">safe</a>');
  });

  it('renders headings, checklists, lists, blockquotes, inline formatting, and suggestion blocks', () => {
    const html = renderMarkdown(
      [
        '## Summary',
        'Uses **bold**, *italic*, and `code`.',
        '',
        '> Quoted note',
        '',
        '- [x] Done item',
        '- [ ] Pending item',
        '',
        '1. First',
        '2. Second',
        '',
        '```ts',
        'const x = 1;',
        '```',
        '',
        '```suggestion',
        'const x = 2;',
        '```',
      ].join('\n'),
    );

    expect(html).toContain('<h2>Summary</h2>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<blockquote>Quoted note</blockquote>');
    expect(html).toContain('class="md-check is-checked"');
    expect(html).toContain('Pending item');
    expect(html).toContain('<ol class="md-list">');
    expect(html).toContain('<span class="md-lang">ts</span>');
    expect(html).toContain('class="md-suggestion"');
    expect(html).toContain('const x = 2;');
  });

  it('renders an empty placeholder when source is blank', () => {
    expect(renderMarkdown('   ')).toContain('(no description)');
  });

  it('handles four-backtick fences and unrecognized fence-like lines without looping', () => {
    const html = renderMarkdown(
      [
        '````md',
        '```ts',
        'const nested = true;',
        '```',
        '````',
        '',
        '````not a valid lang',
        'plain text after malformed fence',
      ].join('\n'),
    );

    expect(html).toContain('<span class="md-lang">md</span>');
    expect(html).toContain('```ts');
    expect(html).toContain('const nested = true;');
    expect(html).toContain('````not a valid lang');
    expect(html).toContain('plain text after malformed fence');
  });
});

describe('formatRelativeTime', () => {
  it('formats recent timestamps concisely and falls back on invalid dates', () => {
    const now = Date.now();
    expect(formatRelativeTime(new Date(now - 10_000).toISOString())).toBe('just now');
    expect(formatRelativeTime(new Date(now - 5 * 60_000).toISOString())).toBe('5m ago');
    expect(formatRelativeTime(new Date(now - 3 * 3_600_000).toISOString())).toBe('3h ago');
    expect(formatRelativeTime(new Date(now - 2 * 86_400_000).toISOString())).toBe('2d ago');
    expect(formatRelativeTime('not-a-date')).toBe('not-a-date');
  });
});
