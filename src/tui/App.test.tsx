import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import type { PrService } from '../local/pr-service.js';
import { App } from './App.js';

function createMockStreams() {
  const stdout = new PassThrough() as PassThrough & {
    columns: number;
    rows: number;
    isTTY: boolean;
  };
  stdout.columns = 120;
  stdout.rows = 30;
  stdout.isTTY = true;

  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: (mode: boolean) => void;
    ref: () => void;
    unref: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {
    /* noop in test stream */
  };
  stdin.ref = () => {
    /* noop in test stream */
  };
  stdin.unref = () => {
    /* noop in test stream */
  };

  let output = '';
  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf-8');
  });

  return { stdout, stdin, getOutput: () => output };
}

function mockService(overrides: Partial<PrService> = {}): PrService {
  return {
    getContext: () => ({
      workspace: '/repo',
      repo: { owner: 'driches', repo: 'vor' },
      auth: { authenticated: true, source: 'GITHUB_TOKEN' },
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
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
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
      }),
    });

    const instance = render(<App service={service} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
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
    const { stdout, stdin, getOutput } = createMockStreams();
    const service = mockService();

    const instance = render(<App service={service} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 60));

    stdin.write('?');
    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain('Keyboard Shortcuts');

    stdin.write('\x1b'); // Esc closes help modal
    await new Promise((r) => setTimeout(r, 40));

    stdin.write('v');
    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain('Press R to run deterministic scanners');

    stdin.write('2');
    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain('Local Workspace');

    stdin.write('3');
    await new Promise((r) => setTimeout(r, 40));
    expect(getOutput()).toContain('Run History');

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
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(getPullRequestDetail).toHaveBeenCalledWith(88);
    expect(getPullRequestDetail).not.toHaveBeenCalledWith(77);
    expect(getOutput()).toContain('PR number 88');

    instance.unmount();
  });

  it('inserts digits 1-3 into the review summary body instead of changing event', async () => {
    const { stdout, stdin } = createMockStreams();
    const submitPrReview = vi.fn(async () => ({ reviewId: 500, commentCount: 0 }));
    const service = mockService({ submitPrReview });

    const instance = render(<App service={service} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    await new Promise((r) => setTimeout(r, 80));
    stdin.write('S');
    await new Promise((r) => setTimeout(r, 40));
    for (const ch of 'Fix 2 bugs') {
      stdin.write(ch);
      await new Promise((r) => setTimeout(r, 5));
    }
    stdin.write('\x13'); // Ctrl+S
    await new Promise((r) => setTimeout(r, 80));

    expect(submitPrReview).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'COMMENT',
        body: 'Fix 2 bugs',
      }),
    );

    instance.unmount();
  });
});
