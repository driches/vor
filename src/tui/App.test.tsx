import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import type { PrService } from '../local/pr-service.js';
import { App } from './App.js';

function createMockStreams({ columns = 120, rows = 30 } = {}) {
  const rawStdout = new PassThrough() as PassThrough & {
    columns: number;
    rows: number;
    isTTY: boolean;
  };
  rawStdout.columns = columns;
  rawStdout.rows = rows;
  rawStdout.isTTY = true;

  const rawStdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: (mode: boolean) => void;
    ref: () => void;
    unref: () => void;
  };
  rawStdin.isTTY = true;
  rawStdin.setRawMode = () => {
    /* noop in test stream */
  };
  rawStdin.ref = () => {
    /* noop in test stream */
  };
  rawStdin.unref = () => {
    /* noop in test stream */
  };

  let output = '';
  let lastFrame = '';
  rawStdout.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf-8');
    output += text;
    lastFrame = text;
  });

  // PassThrough implements the TTY stream subset Ink's render() reads
  // (columns, rows, isTTY, setRawMode, ref, unref), but lacks Node's internal
  // tty.WriteStream/tty.ReadStream socket fields so direct assignment fails.
  // Centralize the conversion here; addressing #5062882284 (Codex review).
  const stdout = rawStdout as unknown as NodeJS.WriteStream;
  const stdin = rawStdin as unknown as NodeJS.ReadStream;

  return {
    stdout,
    stdin,
    writeInput: (chunk: string) => rawStdin.write(chunk),
    getOutput: () => output,
    getLastFrame: () => lastFrame,
  };
}

function mockService(overrides: Partial<PrService> = {}): PrService {
  return {
    getContext: () => ({
      workspace: '/repo',
      repo: { owner: 'driches', repo: 'vor' },
      auth: { authenticated: true, source: 'GITHUB_TOKEN' },
      trustPrCodeDefault: false,
    }),
    listPullRequests: vi.fn(async () => [
      {
        number: 77,
        title: 'Add terminal dashboard',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        headRef: 'feat/tui',
        baseRef: 'main',
        updatedAt: '2026-06-01T00:00:00Z',
        createdAt: '2026-06-01T00:00:00Z',
        labels: [] as string[],
        commentsCount: 0,
        reviewCommentsCount: 0,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
      },
    ]),
    getPullRequestDetail: vi.fn(async () => ({
      owner: 'driches',
      repo: 'vor',
      number: 77,
      title: 'Add terminal dashboard',
      body: 'Full-screen Ink dashboard',
      state: 'open' as const,
      merged: false,
      draft: false,
      author: 'driches',
      baseRef: 'main',
      headRef: 'feat/tui',
      baseSha: 'base',
      headSha: 'head',
      labels: ['ui'],
      additions: 12,
      deletions: 3,
      changedFilesCount: 1,
      htmlUrl: 'https://github.com/driches/vor/pull/77',
      files: [],
      threads: [],
      reviews: [],
      issueComments: [],
    })),
    runPrReview: vi.fn(),
    submitPrReview: vi.fn(),
    replyToReviewThread: vi.fn(),
    postIssueComment: vi.fn(),
    getLocalWorkspaceStatus: () => ({
      branch: 'feat/tui',
      headSha: 'abc123',
      dirty: true,
      files: [],
      additions: 0,
      deletions: 0,
    }),
    runLocalWorkspaceReview: vi.fn(),
    listLocalRuns: () => [],
    getLocalRun: () => null,
    ...overrides,
  };
}

describe('TUI App', () => {
  it('renders GitHub PR list and header when configured', async () => {
    const { stdout, stdin, getOutput } = createMockStreams();
    const service = mockService();

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      // Ink buffers stdout frames until unmount() when process.env.CI is set (`is-in-ci`).
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 50));
    const rendered = getOutput();
    expect(rendered.toLowerCase()).toContain('vor');
    expect(rendered).toContain('driches/vor');
    expect(rendered).toContain('#77');

    instance.unmount();
  });

  it('falls back to local mode when GitHub repo/token are missing', async () => {
    const { stdout, stdin, getOutput } = createMockStreams();
    const service = mockService({
      getContext: () => ({
        workspace: '/repo',
        repo: null,
        auth: { authenticated: false, source: null },
        trustPrCodeDefault: false,
      }),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 50));
    const rendered = getOutput();
    expect(rendered).toContain('local-only');
    expect(rendered).toContain('Local Workspace');

    instance.unmount();
  });

  it('handles keyboard navigation for Help, Vor Review, Local, and Runs views', async () => {
    const { stdout, stdin, writeInput, getOutput, getLastFrame } = createMockStreams();
    const service = mockService();

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await vi.waitFor(() => expect(getOutput()).toContain('Full-screen Ink dashboard'), {
      timeout: 2000,
    });

    writeInput('?');
    await vi.waitFor(() => expect(getOutput()).toContain('Keyboard Shortcuts'), { timeout: 2000 });

    writeInput('\x1b'); // Esc closes help modal
    await vi.waitFor(() => expect(getLastFrame()).not.toContain('Keyboard Shortcuts'), {
      timeout: 2000,
    });

    writeInput('v');
    await vi.waitFor(() => expect(getOutput()).toContain('Press R to run deterministic scanners'), {
      timeout: 2000,
    });

    writeInput('2');
    await vi.waitFor(() => expect(getOutput()).toContain('Local Workspace'), { timeout: 2000 });

    writeInput('3');
    await vi.waitFor(() => expect(getOutput()).toContain('Run History'), { timeout: 2000 });

    instance.unmount();
  });

  it('preserves an explicitly requested initialPr outside the fetched PR list', async () => {
    const { stdout, stdin, getOutput } = createMockStreams();
    const getPullRequestDetail = vi.fn(async (pullNumber: number) => ({
      owner: 'driches',
      repo: 'vor',
      number: pullNumber,
      title: `PR number ${pullNumber}`,
      body: 'Details for explicit PR',
      state: 'closed' as const,
      merged: false,
      draft: false,
      author: 'driches',
      baseRef: 'main',
      headRef: 'fix/old',
      baseSha: 'base',
      headSha: 'head',
      labels: [],
      additions: 1,
      deletions: 1,
      changedFilesCount: 1,
      htmlUrl: `https://github.com/driches/vor/pull/${pullNumber}`,
      files: [],
      threads: [],
      reviews: [],
      issueComments: [],
    }));
    const service = mockService({ getPullRequestDetail });

    const instance = render(<App service={service} initialPr={88} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await vi.waitFor(() => expect(getOutput()).toContain('PR number 88'), { timeout: 2000 });
    expect(getPullRequestDetail).toHaveBeenCalledWith(88);
    expect(getPullRequestDetail).not.toHaveBeenCalledWith(77);

    instance.unmount();
  });

  it('inserts digits 1-3 into the review summary body instead of changing event', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const submitPrReview = vi.fn(async () => ({ reviewId: 500, commentCount: 0 }));
    const service = mockService({ submitPrReview });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await vi.waitFor(() => expect(getOutput()).toContain('Full-screen Ink dashboard'), {
      timeout: 2000,
    });
    writeInput('S');
    await vi.waitFor(() => expect(getOutput()).toContain('Submit GitHub Review'), {
      timeout: 2000,
    });
    // Submit as soon as the last character appears, before passive effects
    // have a chance to replace the previous frame's input handler.
    const submitWhenVisible = (chunk: Buffer) => {
      if (!chunk.toString('utf8').includes('Fix 2 bugs')) return;
      stdout.off('data', submitWhenVisible);
      process.nextTick(() => writeInput('\x13')); // Ctrl+S
    };
    stdout.on('data', submitWhenVisible);
    let typed = '';
    for (const ch of 'Fix 2 bugs') {
      typed += ch;
      writeInput(ch);
      await vi.waitFor(() => expect(getOutput()).toContain(typed), { timeout: 2000 });
    }
    await vi.waitFor(
      () =>
        expect(submitPrReview).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'COMMENT',
            body: 'Fix 2 bugs',
          }),
        ),
      { timeout: 2000 },
    );

    instance.unmount();
  });

  it('displays and submits summary-only findings when inline findings are empty', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const summaryFinding = {
      kind: 'binary' as const,
      scanner: 'image-ocr' as const,
      rule_id: 'ocr:secret',
      file_path: 'docs/screen.png',
      severity: 'critical' as const,
      category: 'security' as const,
      title: 'API key in screenshot',
      description: 'Detected token prefix sk_live_ in PNG image.',
      confidence: 'high' as const,
    };
    const runPrReview = vi.fn(async () => ({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 77,
      headSha: 'head',
      ranAt: '2026-06-01T00:00:00Z',
      ended: 'summary_posted',
      turns: 1,
      costUsd: 0.01,
      findings: [],
      summaryFindings: [summaryFinding],
      logs: [],
    }));
    const submitPrReview = vi.fn(async () => ({ reviewId: 501, commentCount: 0 }));
    const service = mockService({ runPrReview, submitPrReview });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await vi.waitFor(() => expect(getOutput()).toContain('Full-screen Ink dashboard'), {
      timeout: 2000,
    });
    writeInput('R');
    await vi.waitFor(() => expect(getOutput()).toContain('API key in screenshot'), {
      timeout: 2000,
    });
    const rendered = getOutput();
    expect(rendered).toContain('[binary]');
    expect(rendered).not.toContain('No findings reported');

    writeInput('S');
    await vi.waitFor(() => expect(getOutput()).toContain('Submit GitHub Review'), {
      timeout: 2000,
    });
    writeInput('\x13'); // Ctrl+S
    await vi.waitFor(
      () =>
        expect(submitPrReview).toHaveBeenCalledWith(
          expect.objectContaining({
            comments: [],
            summaryFindings: [summaryFinding],
          }),
        ),
      { timeout: 2000 },
    );

    instance.unmount();
  });

  it('defaults trustPrCode to false and toggles it with T before running review', async () => {
    const { stdout, stdin, writeInput, getOutput, getLastFrame } = createMockStreams();
    const runPrReview = vi.fn(async () => ({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 77,
      headSha: 'head',
      ranAt: '2026-06-01T00:00:00Z',
      ended: 'summary_posted',
      turns: 1,
      costUsd: 0,
      findings: [],
      summaryFindings: [],
      logs: [],
    }));
    const service = mockService({ runPrReview });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await vi.waitFor(() => expect(getOutput()).toContain('Full-screen Ink dashboard'), {
      timeout: 2000,
    });
    writeInput('R');
    await vi.waitFor(
      () =>
        expect(runPrReview).toHaveBeenLastCalledWith(
          77,
          expect.objectContaining({ trustPrCode: false }),
        ),
      { timeout: 2000 },
    );

    writeInput('T');
    await vi.waitFor(() => expect(getLastFrame()).toContain('PR checkout trust ENABLED'), {
      timeout: 2000,
    });
    writeInput('R');
    await vi.waitFor(
      () =>
        expect(runPrReview).toHaveBeenLastCalledWith(
          77,
          expect.objectContaining({ trustPrCode: true }),
        ),
      { timeout: 2000 },
    );

    instance.unmount();
  });

  it('keeps PR selection index relative to filtered list without refetching on selection', async () => {
    const { stdout, stdin, writeInput } = createMockStreams();
    const mkPr = (num: number, title: string) => ({
      number: num,
      title,
      state: 'open' as const,
      merged: false,
      draft: false,
      author: 'driches',
      headRef: `feat/pr-${num}`,
      baseRef: 'main',
      updatedAt: '2026-06-01T00:00:00Z',
      createdAt: '2026-06-01T00:00:00Z',
      labels: [] as string[],
      commentsCount: 0,
      reviewCommentsCount: 0,
      htmlUrl: `https://github.com/driches/vor/pull/${num}`,
    });
    const listPullRequests = vi.fn(async () => [
      mkPr(1, 'Unrelated one'),
      mkPr(2, 'Unrelated two'),
      mkPr(3, 'Unrelated three'),
      mkPr(4, 'Match first'),
      mkPr(5, 'Match second'),
      mkPr(6, 'Match third'),
    ]);
    const getPullRequestDetail = vi.fn(async (pullNumber: number) => ({
      owner: 'driches',
      repo: 'vor',
      number: pullNumber,
      title: `PR ${pullNumber}`,
      body: '',
      state: 'open' as const,
      merged: false,
      draft: false,
      author: 'driches',
      baseRef: 'main',
      headRef: `feat/pr-${pullNumber}`,
      baseSha: 'base',
      headSha: 'head',
      labels: [],
      additions: 1,
      deletions: 0,
      changedFilesCount: 1,
      htmlUrl: `https://github.com/driches/vor/pull/${pullNumber}`,
      files: [],
      threads: [],
      reviews: [],
      issueComments: [],
    }));
    const service = mockService({ listPullRequests, getPullRequestDetail });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('/');
    await new Promise((r) => setTimeout(r, 20));
    for (const ch of 'match') {
      writeInput(ch);
      await new Promise((r) => setTimeout(r, 5));
    }
    writeInput('\r'); // Exit search input
    await new Promise((r) => setTimeout(r, 30));
    writeInput('\r'); // Select first match (#4)
    await new Promise((r) => setTimeout(r, 60));
    expect(getPullRequestDetail).toHaveBeenCalledWith(4);

    writeInput('h'); // Back to list
    await new Promise((r) => setTimeout(r, 30));
    writeInput('j'); // Move to second match (#5, not #6)
    await new Promise((r) => setTimeout(r, 60));

    expect(listPullRequests).toHaveBeenCalledTimes(1);
    expect(getPullRequestDetail).toHaveBeenLastCalledWith(5);

    instance.unmount();
  });

  it('strips OSC 52 escape sequences from untrusted PR descriptions, diffs, and threads', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const osc52 = '\x1b]52;c;SGVsbG8=\x07';
    const service = mockService({
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: `Title ${osc52}`,
        body: `Body ${osc52}`,
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base',
        headSha: 'head',
        labels: [],
        additions: 1,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [
          {
            path: 'src/evil.ts',
            status: 'modified' as const,
            additions: 1,
            deletions: 0,
            language: 'typescript',
            isBinary: false,
            isGenerated: false,
            reviewableLines: [[1, 1]] as Array<[number, number]>,
            patch: `@@ -1 +1 @@\n+const s = "${osc52}";`,
          },
        ],
        threads: [
          {
            id: 1,
            path: 'src/evil.ts',
            line: 1,
            side: 'RIGHT' as const,
            outdated: false,
            isVorFinding: false,
            comments: [
              {
                id: 1,
                author: 'attacker',
                body: `Comment ${osc52}`,
                createdAt: '2026-06-01T00:00:00Z',
                updatedAt: '2026-06-01T00:00:00Z',
              },
            ],
          },
        ],
        reviews: [],
        issueComments: [],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('f');
    await new Promise((r) => setTimeout(r, 50));
    writeInput('t');
    await new Promise((r) => setTimeout(r, 50));

    const out = getOutput();
    expect(out).not.toContain('\x1b]52');
    expect(out).not.toContain('52;c;');

    instance.unmount();
  });

  it('allows scrolling thread replies beyond the first six comments', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const comments = Array.from({ length: 10 }, (_, idx) => ({
      id: idx + 1,
      author: `user${idx + 1}`,
      body: `Reply number ${idx + 1}`,
      createdAt: '2026-06-01T00:00:00Z',
      updatedAt: '2026-06-01T00:00:00Z',
    }));
    const service = mockService({
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: 'Long thread PR',
        body: '',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base',
        headSha: 'head',
        labels: [],
        additions: 1,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [],
        threads: [
          {
            id: 1,
            path: 'src/a.ts',
            line: 1,
            side: 'RIGHT' as const,
            outdated: false,
            isVorFinding: false,
            comments,
          },
        ],
        reviews: [],
        issueComments: [],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('t');
    await new Promise((r) => setTimeout(r, 50));
    for (let i = 0; i < 16; i += 1) {
      writeInput('n');
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 50));

    expect(getOutput()).toContain('Reply number 10');
    expect(getOutput()).toContain('10 comment(s)');

    instance.unmount();
  });

  it('wraps and scrolls a long single thread comment body in a narrow pane', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams({ columns: 60 });
    const longBody = `${'detailed rebuttal text '.repeat(14)}THREAD_EVIDENCE_END`;
    const service = mockService({
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: 'Single long comment PR',
        body: '',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base',
        headSha: 'head',
        labels: [],
        additions: 1,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [],
        threads: [
          {
            id: 1,
            path: 'src/a.ts',
            line: 1,
            side: 'RIGHT' as const,
            outdated: false,
            isVorFinding: false,
            comments: [
              {
                id: 1,
                author: 'reviewer',
                body: longBody,
                createdAt: '2026-06-01T00:00:00Z',
                updatedAt: '2026-06-01T00:00:00Z',
              },
            ],
          },
        ],
        reviews: [],
        issueComments: [],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('t');
    await new Promise((r) => setTimeout(r, 50));
    expect(getOutput()).not.toContain('THREAD_EVIDENCE_END');

    for (let i = 0; i < 16; i += 1) {
      writeInput('n');
      await new Promise((r) => setTimeout(r, 12));
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(getOutput()).toContain('THREAD_EVIDENCE_END');

    instance.unmount();
  });

  it('jumps to finding diff row accounting for preceding thread annotations', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const patchLines = ['@@ -1,0 +1,32 @@'];
    for (let i = 1; i <= 32; i += 1) {
      patchLines.push(i === 30 ? '+const x = TARGET_LINE_30;' : `+const l${i} = ${i};`);
    }
    const threads = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      path: 'src/a.ts',
      line: i + 1,
      side: 'RIGHT' as const,
      outdated: false,
      isVorFinding: false,
      comments: [
        {
          id: i + 1,
          author: 'reviewer',
          body: `Note ${i + 1}`,
          createdAt: '2026-06-01T00:00:00Z',
          updatedAt: '2026-06-01T00:00:00Z',
        },
      ],
    }));
    const runPrReview = vi.fn(async () => ({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 77,
      headSha: 'head',
      ranAt: '2026-06-01T00:00:00Z',
      ended: 'summary_posted',
      turns: 1,
      costUsd: 0.01,
      findings: [
        {
          severity: 'important' as const,
          file_path: 'src/a.ts',
          line: 30,
          side: 'RIGHT' as const,
          category: 'bug' as const,
          title: 'Target finding on line 30',
          why_it_matters: 'Needs review at line 30.',
          confidence: 'high' as const,
        },
      ],
      summaryFindings: [],
      logs: [],
    }));
    const service = mockService({
      runPrReview,
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: 'Annotated diff PR',
        body: '',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base',
        headSha: 'head',
        labels: [],
        additions: 32,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [
          {
            path: 'src/a.ts',
            status: 'modified' as const,
            additions: 32,
            deletions: 0,
            isBinary: false,
            language: 'typescript',
            isGenerated: false,
            reviewableLines: [],
            patch: patchLines.join('\n'),
          },
        ],
        threads,
        reviews: [],
        issueComments: [],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('R');
    await new Promise((r) => setTimeout(r, 80));
    writeInput('d');
    await new Promise((r) => setTimeout(r, 80));

    expect(getOutput()).toContain('TARGET_LINE_30');

    instance.unmount();
  });

  it('clears detail errors when switching back to a cached PR', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const listPullRequests = vi.fn(async () => [
      {
        number: 1,
        title: 'Healthy PR',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        headRef: 'feat/one',
        baseRef: 'main',
        updatedAt: '2026-06-01T00:00:00Z',
        createdAt: '2026-06-01T00:00:00Z',
        labels: [] as string[],
        commentsCount: 0,
        reviewCommentsCount: 0,
        htmlUrl: 'https://github.com/driches/vor/pull/1',
      },
      {
        number: 2,
        title: 'Broken PR',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        headRef: 'feat/two',
        baseRef: 'main',
        updatedAt: '2026-06-01T00:00:00Z',
        createdAt: '2026-06-01T00:00:00Z',
        labels: [] as string[],
        commentsCount: 0,
        reviewCommentsCount: 0,
        htmlUrl: 'https://github.com/driches/vor/pull/2',
      },
    ]);
    const getPullRequestDetail = vi.fn(async (pullNumber: number) => {
      if (pullNumber === 2) throw new Error('PR 2 failed');
      return {
        owner: 'driches',
        repo: 'vor',
        number: 1,
        title: 'Title PR 1',
        body: 'Body of cached PR 1',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/one',
        baseSha: 'base',
        headSha: 'head',
        labels: [],
        additions: 1,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/1',
        files: [],
        threads: [],
        reviews: [],
        issueComments: [],
      };
    });
    const service = mockService({ listPullRequests, getPullRequestDetail });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    expect(getOutput()).toContain('Body of cached PR 1');

    writeInput('j'); // Navigate to failing PR #2
    await new Promise((r) => setTimeout(r, 60));
    expect(getOutput()).toContain('PR 2 failed');

    writeInput('k'); // Return to cached PR #1
    await new Promise((r) => setTimeout(r, 60));
    const afterReturn = getOutput().split('PR 2 failed').pop() ?? '';
    expect(afterReturn).toContain('Body of cached PR 1');
    expect(afterReturn).not.toContain('PR 2 failed');

    instance.unmount();
  });

  it('scrolls long finding explanations in a narrow pane to reveal the end marker', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams({ columns: 60 });
    const longExplanation = `${'explanation word '.repeat(20)}END_MARKER_VISIBLE`;
    const runPrReview = vi.fn(async () => ({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 77,
      headSha: 'head',
      ranAt: '2026-06-01T00:00:00Z',
      ended: 'summary_posted',
      turns: 1,
      costUsd: 0.01,
      findings: [
        {
          severity: 'important' as const,
          file_path: 'src/a.ts',
          line: 10,
          side: 'RIGHT' as const,
          category: 'bug' as const,
          title: 'Long finding explanation',
          why_it_matters: longExplanation,
          confidence: 'high' as const,
        },
      ],
      summaryFindings: [],
      logs: [],
    }));
    const service = mockService({ runPrReview });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('R');
    await new Promise((r) => setTimeout(r, 80));
    expect(getOutput()).toContain('n/p:scroll');
    expect(getOutput()).not.toContain('END_MARKER_VISIBLE');

    for (let i = 0; i < 20; i += 1) {
      writeInput('n');
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(getOutput()).toContain('END_MARKER_VISIBLE');

    instance.unmount();
  });

  it('warns on incomplete PR review instead of claiming no findings reported', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const runPrReview = vi.fn(async () => ({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 77,
      headSha: 'head',
      ranAt: '2026-06-01T00:00:00Z',
      ended: 'budget_exceeded',
      turns: 3,
      costUsd: 0.5,
      findings: [],
      summaryFindings: [],
      logs: [],
    }));
    const service = mockService({ runPrReview });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('R');
    await new Promise((r) => setTimeout(r, 80));
    const rendered = getOutput();
    expect(rendered).toContain('ended early (budget_exceeded)');
    expect(rendered).not.toContain('No findings reported');

    instance.unmount();
  });

  it('cancels an active review and waits for it to settle before exiting', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    let capturedSignal: AbortSignal | undefined;
    let resolveReview!: () => void;
    const runPrReview = vi.fn(
      (_pullNumber: number, opts?: { signal?: AbortSignal }) =>
        new Promise<{
          owner: string;
          repo: string;
          pullNumber: number;
          headSha: string;
          ranAt: string;
          ended: string;
          turns: number;
          costUsd: number;
          findings: [];
          summaryFindings: [];
          logs: [];
        }>((resolve) => {
          capturedSignal = opts?.signal;
          resolveReview = () =>
            resolve({
              owner: 'driches',
              repo: 'vor',
              pullNumber: 77,
              headSha: 'head',
              ranAt: '2026-06-01T00:00:00Z',
              ended: 'aborted',
              turns: 0,
              costUsd: 0,
              findings: [],
              summaryFindings: [],
              logs: [],
            });
        }),
    );
    const onExit = vi.fn();
    const service = mockService({ runPrReview });

    const instance = render(<App service={service} onExit={onExit} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('R');
    await new Promise((r) => setTimeout(r, 40));
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    writeInput('q');
    await new Promise((r) => setTimeout(r, 40));
    expect(capturedSignal?.aborted).toBe(true);
    expect(onExit).not.toHaveBeenCalled();
    expect(getOutput()).toContain('Canceling active review');

    resolveReview();
    await new Promise((r) => setTimeout(r, 60));
    expect(onExit).toHaveBeenCalledOnce();

    instance.unmount();
  });

  it('cancels both concurrent PR and local reviews and waits for both before exiting', async () => {
    const { stdout, stdin, writeInput } = createMockStreams();
    let prSignal: AbortSignal | undefined;
    let localSignal: AbortSignal | undefined;
    let resolvePr!: () => void;
    let resolveLocal!: () => void;

    const runPrReview = vi.fn(
      (_pullNumber: number, opts?: { signal?: AbortSignal }) =>
        new Promise<{
          owner: string;
          repo: string;
          pullNumber: number;
          headSha: string;
          ranAt: string;
          ended: string;
          turns: number;
          costUsd: number;
          findings: [];
          summaryFindings: [];
          logs: [];
        }>((resolve) => {
          prSignal = opts?.signal;
          resolvePr = () =>
            resolve({
              owner: 'driches',
              repo: 'vor',
              pullNumber: 77,
              headSha: 'head',
              ranAt: '2026-06-01T00:00:00Z',
              ended: 'aborted',
              turns: 0,
              costUsd: 0,
              findings: [],
              summaryFindings: [],
              logs: [],
            });
        }),
    );

    const runLocalWorkspaceReview = vi.fn(
      (opts?: { signal?: AbortSignal }) =>
        new Promise<import('../local/types.js').LocalRunRecord>((resolve) => {
          localSignal = opts?.signal;
          resolveLocal = () =>
            resolve({
              id: 'run-abort',
              timestamp: '2026-06-01T00:00:00Z',
              workspace: '/tmp/ws',
              target: 'working-tree',
              base: { ref: 'HEAD', sha: 'base' },
              head: { ref: 'working-tree', sha: null },
              project_slug: 'vor',
              config_path: '.vor.yml',
              files: 0,
              additions: 0,
              deletions: 0,
              result: {
                comment_count: 0,
                ended: 'aborted',
                turns: 0,
                cost_usd: 0,
                dry_run: true,
                kept_comments: [],
              },
            });
        }),
    );

    const onExit = vi.fn();
    const service = mockService({ runPrReview, runLocalWorkspaceReview });

    const instance = render(<App service={service} onExit={onExit} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('R');
    await vi.waitFor(() => expect(prSignal?.aborted).toBe(false), { timeout: 2000 });
    writeInput('2');
    await new Promise((r) => setTimeout(r, 30));
    writeInput('R');
    await vi.waitFor(() => expect(localSignal?.aborted).toBe(false), { timeout: 2000 });

    writeInput('q');
    await vi.waitFor(
      () => {
        expect(prSignal?.aborted).toBe(true);
        expect(localSignal?.aborted).toBe(true);
      },
      { timeout: 2000 },
    );
    expect(onExit).not.toHaveBeenCalled();

    resolveLocal();
    await new Promise((r) => setTimeout(r, 40));
    expect(onExit).not.toHaveBeenCalled();

    resolvePr();
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce(), { timeout: 2000 });

    instance.unmount();
  });

  it('does not attach historical saved run findings to a different local workspace snapshot', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const service = mockService({
      getLocalWorkspaceStatus: () => ({
        branch: 'feat/new',
        headSha: 'NEW_SHA',
        dirty: true,
        files: [
          {
            path: 'src/a.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            isBinary: false,
            language: 'typescript',
            isGenerated: false,
            reviewableLines: [],
            patch: '@@ -1,0 +1,1 @@\n+export const current = true;',
          },
        ],
        additions: 1,
        deletions: 0,
      }),
      listLocalRuns: () => [
        {
          id: 'run-old',
          timestamp: '2026-06-01T00:00:00Z',
          target: 'working-tree',
          base: { ref: 'HEAD', sha: 'OLD_SHA' },
          head: { ref: 'working-tree', sha: null },
          workspace: '/tmp/ws',
          project_slug: 'vor',
          config_path: '.vor.yml',
          files: 1,
          additions: 1,
          deletions: 0,
          result: {
            comment_count: 1,
            ended: 'summary_posted',
            turns: 1,
            cost_usd: 0.01,
            dry_run: true,
            kept_comments: [
              {
                severity: 'critical',
                file_path: 'src/a.ts',
                line: 1,
                side: 'RIGHT',
                category: 'bug',
                title: 'STALE_OLD_FINDING',
                why_it_matters: 'Belongs to OLD_SHA only.',
                confidence: 'high',
              },
            ],
          },
        },
      ],
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('2');
    await new Promise((r) => setTimeout(r, 60));
    expect(getOutput()).toContain('export const current = true;');
    expect(getOutput()).not.toContain('STALE_OLD_FINDING');

    instance.unmount();
  });

  it('wraps long saved finding details in Runs so scrolling reveals the end marker', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams({ columns: 120 });
    const longDetail = `${'saved run explanation detail '.repeat(14)}RUNS_DETAIL_END`;
    const service = mockService({
      listLocalRuns: () => [
        {
          id: 'run-long',
          timestamp: '2026-06-01T00:00:00Z',
          target: 'working-tree',
          base: { ref: 'HEAD', sha: 'abc1234' },
          head: { ref: 'working-tree', sha: null },
          workspace: '/tmp/ws',
          project_slug: 'vor',
          config_path: '.vor.yml',
          files: 1,
          additions: 1,
          deletions: 0,
          result: {
            comment_count: 1,
            ended: 'summary_posted',
            turns: 1,
            cost_usd: 0.01,
            dry_run: true,
            kept_comments: [
              {
                severity: 'important',
                file_path: 'src/a.ts',
                line: 1,
                side: 'RIGHT',
                category: 'bug',
                title: 'Long saved finding',
                why_it_matters: longDetail,
                confidence: 'high',
              },
            ],
          },
        },
      ],
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('3');
    await new Promise((r) => setTimeout(r, 60));
    expect(getOutput()).toContain('Long saved finding');
    expect(getOutput()).toContain('RUNS_DETAIL_END');

    instance.unmount();
  });

  it('wraps long diff source lines in a narrow pane without dropping trailing calls', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams({ columns: 60 });
    const longLine = '+const out = computeValue(firstArg, secondArg); TRAILING_CALL_OK();';
    const service = mockService({
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: 'Long diff line PR',
        body: '',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base',
        headSha: 'head',
        labels: [],
        additions: 1,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [
          {
            path: 'src/long.ts',
            status: 'modified' as const,
            additions: 1,
            deletions: 0,
            isBinary: false,
            language: 'typescript',
            isGenerated: false,
            reviewableLines: [],
            patch: `@@ -1,0 +1,1 @@\n${longLine}`,
          },
        ],
        threads: [],
        reviews: [],
        issueComments: [],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('f');
    await new Promise((r) => setTimeout(r, 60));
    const rendered = getOutput().replace(/[│↳\s]+/g, '');
    expect(rendered).toContain('TRAILING_CALL_OK()');

    instance.unmount();
  });

  it('does not annotate PR diff with findings from a different reviewed commit SHA', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const runPrReview = vi.fn(async () => ({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 77,
      headSha: 'OLD_REVIEWED_SHA',
      ranAt: '2026-06-01T00:00:00Z',
      ended: 'summary_posted',
      turns: 1,
      costUsd: 0.01,
      findings: [
        {
          severity: 'critical' as const,
          file_path: 'src/a.ts',
          line: 1,
          side: 'RIGHT' as const,
          category: 'bug' as const,
          title: 'STALE_PR_FINDING',
          why_it_matters: 'Belongs to OLD_REVIEWED_SHA only.',
          confidence: 'high' as const,
        },
      ],
      summaryFindings: [],
      logs: [],
    }));
    const service = mockService({
      runPrReview,
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: 'Moved head PR',
        body: '',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base',
        headSha: 'NEW_PR_HEAD_SHA',
        labels: [],
        additions: 1,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [
          {
            path: 'src/a.ts',
            status: 'modified' as const,
            additions: 1,
            deletions: 0,
            isBinary: false,
            language: 'typescript',
            isGenerated: false,
            reviewableLines: [],
            patch: '@@ -1,0 +1,1 @@\n+export const current = 1;',
          },
        ],
        threads: [],
        reviews: [],
        issueComments: [],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('R');
    await new Promise((r) => setTimeout(r, 80));
    writeInput('f');
    await new Promise((r) => setTimeout(r, 60));
    const afterDiffSwitch = getOutput().split('export const current = 1;').pop() ?? '';
    expect(afterDiffSwitch).not.toContain('STALE_PR_FINDING');

    instance.unmount();
  });

  it('wraps wide CJK diff lines by terminal display width without truncating the suffix', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams({ columns: 60 });
    const wideLine = `+${'漢'.repeat(38)}終端`;
    const service = mockService({
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: 'Wide CJK diff PR',
        body: '',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base',
        headSha: 'head',
        labels: [],
        additions: 1,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [
          {
            path: 'src/cjk.ts',
            status: 'modified' as const,
            additions: 1,
            deletions: 0,
            isBinary: false,
            language: 'typescript',
            isGenerated: false,
            reviewableLines: [],
            patch: `@@ -1,0 +1,1 @@\n${wideLine}`,
          },
        ],
        threads: [],
        reviews: [],
        issueComments: [],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('f');
    await new Promise((r) => setTimeout(r, 60));
    const rendered = getOutput().replace(/[│↳\s]+/g, '');
    expect(rendered).toContain('終端');

    instance.unmount();
  });

  it('keeps general PR conversation comments beyond line 4 scrollable in Overview', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const service = mockService({
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: 'Long conversation PR',
        body: '',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base',
        headSha: 'head',
        labels: [],
        additions: 1,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [],
        threads: [],
        reviews: [],
        issueComments: [
          {
            id: 1,
            author: 'reviewer',
            body: 'Line 1\nLine 2\nLine 3\nLine 4\nFIFTH_LINE_REBUTTAL',
            createdAt: '2026-06-01T00:00:00Z',
            updatedAt: '2026-06-01T00:00:00Z',
          },
        ],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('o');
    await vi.waitFor(() => expect(getOutput()).toContain('FIFTH_LINE_REBUTTAL'), { timeout: 2000 });

    instance.unmount();
  });

  it('renders submitted review bodies wrapped in the Overview viewport', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const service = mockService({
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: 'Review body PR',
        body: '',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base',
        headSha: 'head',
        labels: [],
        additions: 1,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [],
        threads: [],
        reviews: [
          {
            id: 99,
            author: 'reviewer',
            state: 'CHANGES_REQUESTED',
            body: 'Please split the retry logic before merging. REVIEW_BODY_EXPLANATION',
            submittedAt: '2026-06-01T00:00:00Z',
            isVor: false,
          },
        ],
        issueComments: [],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('o');
    await vi.waitFor(() => expect(getOutput()).toContain('REVIEW_BODY_EXPLANATION'), {
      timeout: 2000,
    });

    instance.unmount();
  });

  it('wraps long PR description paragraphs and checklists in a narrow Overview pane', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams({ columns: 60 });
    const service = mockService({
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: 'Long description PR',
        body: [
          '### Deployment notes that extend beyond sixty terminal columns HEADING_TAIL',
          '- [ ] Verify migration order carefully across every environment CHECKLIST_TAIL',
          'This paragraph explains a critical rollout constraint that exceeds width sixty WARNING_TAIL',
        ].join('\n'),
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base',
        headSha: 'head',
        labels: [],
        additions: 1,
        deletions: 0,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [],
        threads: [],
        reviews: [],
        issueComments: [],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('o');
    await vi.waitFor(
      () => {
        const out = getOutput();
        expect(out).toContain('HEADING_TAIL');
        expect(out).toContain('CHECKLIST_TAIL');
        expect(out).toContain('WARNING_TAIL');
      },
      { timeout: 2000 },
    );

    instance.unmount();
  });

  it('includes summary-only findings in RunsPane counts and detail view', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const service = mockService({
      listLocalRuns: () => [
        {
          id: 'run-summary-only',
          timestamp: '2026-06-01T00:00:00Z',
          target: 'working-tree',
          base: { ref: 'HEAD', sha: 'abc1234' },
          head: { ref: 'working-tree', sha: null },
          workspace: '/tmp/ws',
          project_slug: 'vor',
          config_path: '.vor.yml',
          files: 1,
          additions: 0,
          deletions: 0,
          result: {
            comment_count: 0,
            ended: 'summary_posted',
            turns: 1,
            cost_usd: 0.01,
            dry_run: true,
            kept_comments: [],
            summary_findings: [
              {
                kind: 'binary',
                scanner: 'image-ocr',
                severity: 'critical',
                category: 'security',
                file_path: 'docs/screenshot.png',
                rule_id: 'ocr-secret',
                title: 'Secret exposed in screenshot',
                description: 'OCR_SECRET_BODY_VISIBLE',
                confidence: 'high',
              },
            ],
          },
        },
      ],
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('3');
    await vi.waitFor(
      () => {
        const out = getOutput();
        expect(out).toContain('1f');
        expect(out).toContain('Secret exposed in screenshot');
        expect(out).toContain('OCR_SECRET_BODY_VISIBLE');
        expect(out).not.toContain('No findings.');
      },
      { timeout: 2000 },
    );

    instance.unmount();
  });

  it('distinguishes incomplete saved reviews from clean runs in RunsPane', async () => {
    const { stdout, stdin, writeInput, getOutput } = createMockStreams();
    const service = mockService({
      listLocalRuns: () => [
        {
          id: 'run-incomplete',
          timestamp: '2026-06-01T00:00:00Z',
          target: 'working-tree',
          base: { ref: 'HEAD', sha: 'abc1234' },
          head: { ref: 'working-tree', sha: null },
          workspace: '/tmp/ws',
          project_slug: 'vor',
          config_path: '.vor.yml',
          files: 1,
          additions: 1,
          deletions: 0,
          result: {
            comment_count: 0,
            ended: 'budget_exceeded',
            turns: 10,
            cost_usd: 0.42,
            dry_run: true,
            kept_comments: [],
          },
        },
      ],
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    writeInput('3');
    await vi.waitFor(
      () => {
        const out = getOutput();
        expect(out).toContain('incomplete');
        expect(out).toContain('budget_exceeded');
        expect(out).not.toContain('· clean ·');
        expect(out).not.toContain('No findings.');
      },
      { timeout: 2000 },
    );

    instance.unmount();
  });

  it('does not annotate PR diff when only the reviewed base SHA changed', async () => {
    const { stdout, stdin, writeInput, getOutput, getLastFrame } = createMockStreams();
    const runPrReview = vi.fn(async () => ({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 77,
      headSha: 'head-same',
      baseSha: 'base-old',
      ranAt: '2026-06-01T00:00:00Z',
      ended: 'summary_posted',
      turns: 1,
      costUsd: 0.01,
      findings: [
        {
          severity: 'important' as const,
          file_path: 'src/base.ts',
          line: 1,
          side: 'LEFT' as const,
          category: 'bug' as const,
          title: 'STALE_BASE_ANNOTATION',
          why_it_matters: 'Belongs to the old base comparison.',
          confidence: 'high' as const,
        },
      ],
      summaryFindings: [],
      logs: [],
    }));
    const service = mockService({
      runPrReview,
      getPullRequestDetail: vi.fn(async () => ({
        owner: 'driches',
        repo: 'vor',
        number: 77,
        title: 'Base retarget PR',
        body: '',
        state: 'open' as const,
        merged: false,
        draft: false,
        author: 'driches',
        baseRef: 'main',
        headRef: 'feat/tui',
        baseSha: 'base-new',
        headSha: 'head-same',
        labels: [],
        additions: 1,
        deletions: 1,
        changedFilesCount: 1,
        htmlUrl: 'https://github.com/driches/vor/pull/77',
        files: [
          {
            path: 'src/base.ts',
            status: 'modified' as const,
            additions: 1,
            deletions: 1,
            isBinary: false,
            language: 'typescript',
            isGenerated: false,
            reviewableLines: [],
            patch: '@@ -1,1 +1,1 @@\n-export const oldVal = 1;\n+export const newVal = 2;',
          },
        ],
        threads: [],
        reviews: [],
        issueComments: [],
      })),
    });

    const instance = render(<App service={service} />, {
      stdout,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await vi.waitFor(() => expect(getOutput()).toContain('Base retarget PR'), { timeout: 2000 });
    writeInput('R');
    await vi.waitFor(() => expect(runPrReview).toHaveBeenCalledOnce(), { timeout: 2000 });
    await vi.waitFor(() => expect(getOutput()).toContain('STALE_BASE_ANNOTATION'), {
      timeout: 2000,
    });
    writeInput('f');
    await vi.waitFor(() => expect(getLastFrame()).toContain('oldVal'), { timeout: 2000 });
    expect(getLastFrame()).not.toContain('STALE_BASE_ANNOTATION');

    instance.unmount();
  });
});
