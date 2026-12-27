import { describe, expect, it } from 'vitest';
import type { PrListItem } from '../local/pr-service.js';
import type { PostedComment } from '../types.js';
import {
  clampIndex,
  clearAllFindings,
  computeViewportWindow,
  doesLocalRunMatchWorkspace,
  filterPrs,
  initTriageSelection,
  renderDiffBar,
  resolveSubmissionCommitSha,
  sanitizeTerminalText,
  selectAllFindings,
  selectedFindings,
  terminalDisplayWidth,
  toggleFindingSelection,
  truncateText,
  wrapCodeLine,
  wrapTerminalLines,
} from './state.js';

const sampleFindings: PostedComment[] = [
  {
    severity: 'critical',
    file_path: 'src/a.ts',
    line: 10,
    side: 'RIGHT',
    category: 'security',
    title: 'Injection risk',
    why_it_matters: 'Unsanitized input.',
    confidence: 'high',
  },
  {
    severity: 'minor',
    file_path: 'src/b.ts',
    line: 20,
    side: 'RIGHT',
    category: 'readability',
    title: 'Long function',
    why_it_matters: 'Hard to read.',
    confidence: 'medium',
  },
];

describe('TUI triage selection', () => {
  it('selects all by default and toggles individual items', () => {
    let sel = initTriageSelection(sampleFindings);
    expect(selectedFindings(sampleFindings, sel)).toHaveLength(2);

    sel = toggleFindingSelection(sel, sampleFindings[0]!, 0);
    expect(selectedFindings(sampleFindings, sel).map((f) => f.title)).toEqual(['Long function']);

    sel = clearAllFindings(sampleFindings);
    expect(selectedFindings(sampleFindings, sel)).toHaveLength(0);

    sel = selectAllFindings(sampleFindings);
    expect(selectedFindings(sampleFindings, sel)).toHaveLength(2);
  });
});

describe('TUI filtering and viewport helpers', () => {
  const prs: PrListItem[] = [
    {
      number: 12,
      title: 'Fix auth timeout',
      state: 'open',
      merged: false,
      draft: false,
      author: 'alice',
      headRef: 'fix/auth',
      baseRef: 'main',
      updatedAt: '2026-06-01T00:00:00Z',
      createdAt: '2026-06-01T00:00:00Z',
      labels: ['bug'],
      commentsCount: 0,
      reviewCommentsCount: 0,
      htmlUrl: 'https://github.com/o/r/pull/12',
    },
    {
      number: 34,
      title: 'Add TUI dashboard',
      state: 'open',
      merged: false,
      draft: true,
      author: 'bob',
      headRef: 'feat/tui',
      baseRef: 'main',
      updatedAt: '2026-06-02T00:00:00Z',
      createdAt: '2026-06-02T00:00:00Z',
      labels: ['ui'],
      commentsCount: 0,
      reviewCommentsCount: 0,
      htmlUrl: 'https://github.com/o/r/pull/34',
    },
  ];

  it('filters PRs by number, title, author, branch, and label', () => {
    expect(filterPrs(prs, '')).toHaveLength(2);
    expect(filterPrs(prs, '34').map((p) => p.number)).toEqual([34]);
    expect(filterPrs(prs, 'alice').map((p) => p.number)).toEqual([12]);
    expect(filterPrs(prs, 'feat/tui').map((p) => p.number)).toEqual([34]);
    expect(filterPrs(prs, 'bug').map((p) => p.number)).toEqual([12]);
  });

  it('clamps indexes and computes bounded viewport windows', () => {
    expect(clampIndex(-5, 3)).toBe(0);
    expect(clampIndex(10, 3)).toBe(2);
    expect(clampIndex(0, 0)).toBe(0);

    expect(computeViewportWindow(3, 1, 10)).toEqual({ start: 0, end: 3 });
    expect(computeViewportWindow(20, 0, 6)).toEqual({ start: 0, end: 6 });
    expect(computeViewportWindow(20, 19, 6)).toEqual({ start: 14, end: 20 });
    expect(computeViewportWindow(20, 10, 6)).toEqual({ start: 7, end: 13 });
  });

  it('computes proportional diff bars within the requested width', () => {
    expect(renderDiffBar(0, 0, 6)).toEqual({ plus: '', minus: '', empty: '░░░░░░' });
    const mixed = renderDiffBar(75, 25, 8);
    expect(mixed.plus.length).toBe(6);
    expect(mixed.minus.length).toBe(2);
    expect(mixed.empty.length).toBe(0);
    const tinyDel = renderDiffBar(1000, 1, 8);
    expect(tinyDel.minus.length).toBe(1);
    expect(tinyDel.plus.length + tinyDel.minus.length + tinyDel.empty.length).toBe(8);
  });

  it('strips ANSI/OSC/DCS/C1 terminal control sequences from untrusted text', () => {
    expect(sanitizeTerminalText('a\x1b]52;c;SGVsbG8=\x07b')).toBe('ab');
    expect(sanitizeTerminalText('a\x1b]52;c;SGVsbG8=\x1b\\b')).toBe('ab');
    expect(sanitizeTerminalText('a\x1b]52;c;SGVsbG8=')).toBe('a');
    expect(sanitizeTerminalText('a\x9d52;c;SGVsbG8=\x9cb')).toBe('ab');
    expect(sanitizeTerminalText('\x1b[31mred\x1b[0m')).toBe('red');
    expect(sanitizeTerminalText('x\x1bP1$q\x1b\\y')).toBe('xy');
    expect(sanitizeTerminalText('line1\r\nline2\x07!')).toBe('line1  line2!');
    expect(sanitizeTerminalText('ok ✓ — café')).toBe('ok ✓ — café');
  });

  it('preserves the reviewed commit SHA even without inline findings', () => {
    expect(resolveSubmissionCommitSha('old-sha', 'new-sha')).toEqual({
      commitId: 'new-sha',
      shaMismatch: true,
    });
    expect(resolveSubmissionCommitSha('same-sha', 'same-sha')).toEqual({
      commitId: 'same-sha',
      shaMismatch: false,
    });
    expect(resolveSubmissionCommitSha('pr-sha', null)).toEqual({
      commitId: 'pr-sha',
      shaMismatch: false,
    });
  });

  it('wraps terminal lines cleanly without dropping characters and sanitizes escapes', () => {
    const wrapped = wrapTerminalLines(
      'alpha beta \x1b[31mgamma\x1b[0m delta epsilon superlongtokenwithoutspaces',
      12,
    );
    expect(wrapped.every((line) => line.length <= 12)).toBe(true);
    expect(wrapped.join(' ')).toContain('alpha beta');
    expect(wrapped.join(' ')).toContain('gamma');
    expect(wrapped.join('')).not.toContain('\x1b');
    expect(wrapped.join('')).toContain('superlongtokenwithoutspaces');
    expect(wrapTerminalLines('', 10)).toEqual([]);
  });

  it('matches saved local runs strictly against the current workspace snapshot', () => {
    const baseStatus = {
      branch: 'main',
      headSha: 'new-sha',
      dirty: true,
      files: [],
      additions: 10,
      deletions: 2,
      diffFingerprint: 'fp-new',
    };
    const matchingWorktree = {
      id: 'run-1',
      timestamp: '2026-06-01T00:00:00Z',
      target: 'working-tree' as const,
      base: { ref: 'HEAD', sha: 'new-sha' },
      head: { ref: 'working-tree', sha: null },
      workspace: '/tmp/ws',
      project_slug: 'vor',
      config_path: '.vor.yml',
      files: 0,
      additions: 10,
      deletions: 2,
      diff_fingerprint: 'fp-new',
      result: {
        comment_count: 0,
        ended: 'summary_posted',
        turns: 1,
        cost_usd: 0,
        dry_run: true,
        kept_comments: [],
      },
    };
    expect(doesLocalRunMatchWorkspace(matchingWorktree, baseStatus)).toBe(true);
    expect(
      doesLocalRunMatchWorkspace(matchingWorktree, { ...baseStatus, diffFingerprint: 'fp-other' }),
    ).toBe(false);
    expect(
      doesLocalRunMatchWorkspace(matchingWorktree, { ...baseStatus, diffFingerprint: undefined }),
    ).toBe(false);
    expect(
      doesLocalRunMatchWorkspace({ ...matchingWorktree, diff_fingerprint: undefined }, baseStatus),
    ).toBe(false);
    expect(
      doesLocalRunMatchWorkspace(matchingWorktree, { ...baseStatus, headSha: 'old-sha' }),
    ).toBe(false);
    expect(doesLocalRunMatchWorkspace(matchingWorktree, { ...baseStatus, dirty: false })).toBe(
      false,
    );
    const matchingRange = {
      ...matchingWorktree,
      target: 'range' as const,
      base: { ref: 'origin/main', sha: 'base-sha' },
      head: { ref: 'HEAD', sha: 'new-sha' },
    };
    expect(doesLocalRunMatchWorkspace(matchingRange, { ...baseStatus, dirty: false })).toBe(true);
    expect(doesLocalRunMatchWorkspace(null, baseStatus)).toBe(false);
  });

  it('wraps code lines in fixed chunks while preserving indentation and sanitizing escapes', () => {
    expect(wrapCodeLine('', 10)).toEqual(['']);
    const chunks = wrapCodeLine('  const x = \x1b[31mcall()\x1b[0m; trailingCall();', 12);
    expect(chunks.every((c) => terminalDisplayWidth(c) <= 12)).toBe(true);
    expect(chunks.join('')).toBe('  const x = call(); trailingCall();');
  });

  it('measures and wraps CJK and emoji characters by terminal display width', () => {
    const cjk = '漢'.repeat(40);
    expect(terminalDisplayWidth(cjk)).toBe(80);
    const wrappedCode = wrapCodeLine(cjk, 20);
    expect(wrappedCode.length).toBe(4);
    expect(wrappedCode.every((c) => terminalDisplayWidth(c) <= 20)).toBe(true);
    expect(wrappedCode.join('')).toBe(cjk);

    const wrappedText = wrapTerminalLines(`prefix ${cjk} end`, 20);
    expect(wrappedText.every((c) => terminalDisplayWidth(c) <= 20)).toBe(true);
    expect(wrappedText.join('')).toContain('end');

    const truncated = truncateText('漢漢漢漢漢', 7);
    expect(truncated).toBe('漢漢漢…');
    expect(terminalDisplayWidth(truncated)).toBe(7);

    expect(terminalDisplayWidth('ab')).toBe(2);
    expect(terminalDisplayWidth('\u{1F680}')).toBe(2);
  });
});
