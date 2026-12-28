import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { parseUnifiedDiff } from '../github/diff-parser.js';
import { createOctokitRemoteRepoContent } from '../github/source-control-adapter.js';
import { loadWorkspaceResolveContext } from '../architecture/workspace-resolve.js';
import { createFsTempWorkspacePort } from '../composition/local.js';
import { createLocalSourceControl } from '../local/git-source-control.js';
import { createReferenceLoader } from '../references/loader.js';
import { resolveArchitectureSpec } from '../architecture/presets.js';
import { runRepoArchitectureCheck } from '../architecture/repo-scan.js';
import { saveArchBaseline } from '../architecture/loader.js';
import { repoRoot } from '../local/git.js';
import type { LocalRunRecord } from '../local/types.js';
import type { OrchestratorInput, OrchestratorOutput } from '../orchestrator.js';
import { packageVersion } from '../util/package-version.js';
import type { McpToolDeps, TempWorkspacePort } from '../ports/mcp.js';
import type { RemoteRepoContentPort } from '../ports/source-control.js';
import { _clearRegisteredSecrets, registerSecret } from '../util/secrets.js';
import { buildMcpServer } from './server.js';
import { createHandlers } from './tools.js';

function record(id: string): LocalRunRecord {
  return {
    id,
    timestamp: '2026-06-07T00:00:00.000Z',
    target: 'working-tree',
    base: { ref: 'HEAD', sha: 'a'.repeat(40) },
    head: { ref: 'working-tree', sha: null },
    workspace: '/ws',
    project_slug: 'ws-1234abcd',
    config_path: '.vor.yml',
    files: 1,
    additions: 3,
    deletions: 0,
    result: {
      comment_count: 1,
      ended: 'summary_posted',
      turns: 2,
      cost_usd: 0.05,
      dry_run: true,
      kept_comments: [
        {
          severity: 'important',
          file_path: 'src/a.ts',
          line: 10,
          side: 'RIGHT',
          category: 'bug',
          title: 'Off-by-one',
          why_it_matters: 'Loop overruns the array.',
          suggestion: 'i < n',
          confidence: 'high',
        },
      ],
    },
  };
}

function deps(overrides: Partial<McpToolDeps> = {}): McpToolDeps {
  return {
    runLocalReview: vi.fn(async () => record('new-run')),
    saveRun: vi.fn(() => '/path/new-run.json'),
    listRuns: vi.fn(() => [record('r1'), record('r2')]),
    getRun: vi.fn((_ws: string, id: string) => (id === 'r1' ? record('r1') : null)),
    repoRoot,
    workspaceResolveLoader: loadWorkspaceResolveContext,
    loadReferences: createReferenceLoader(),
    parseUnifiedDiff,
    createDiffSourceControl: createLocalSourceControl,
    tempWorkspace: createFsTempWorkspacePort(),
    workspace: '/ws',
    ...overrides,
  };
}

function parse(result: { content: { text: string }[] }): unknown {
  return JSON.parse(result.content[0]!.text);
}

describe('MCP tool handlers', () => {
  it('review_local_changes runs, saves, and returns a compact summary', async () => {
    const d = deps();
    const h = createHandlers(d);
    const res = await h.review_local_changes({ target: 'working-tree' });
    expect(d.runLocalReview).toHaveBeenCalledOnce();
    expect(d.saveRun).toHaveBeenCalledOnce();
    const body = parse(res) as { findings: { title: string }[]; cost_usd: number };
    expect(body.findings[0]!.title).toBe('Off-by-one');
    expect(body.cost_usd).toBe(0.05);
  });

  it('review_local_changes honors save:false', async () => {
    const d = deps();
    const h = createHandlers(d);
    await h.review_local_changes({ save: false });
    expect(d.saveRun).not.toHaveBeenCalled();
  });

  it('review_local_changes reports failures as an error result', async () => {
    const d = deps({
      runLocalReview: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const res = await createHandlers(d).review_local_changes({});
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('boom');
  });

  it('list_runs returns summaries', async () => {
    const res = await createHandlers(deps()).list_runs({});
    const body = parse(res) as unknown[];
    expect(body).toHaveLength(2);
  });

  it('get_run returns a found run and errors on a missing one', async () => {
    const h = createHandlers(deps());
    expect((parse(await h.get_run({ id: 'r1' })) as { id: string }).id).toBe('r1');
    const missing = await h.get_run({ id: 'nope' });
    expect(missing.isError).toBe(true);
  });

  it('get_config confines config_path to the workspace', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'vor-cfg-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    // Recognizable in-repo config, plus an out-of-repo file a traversal would hit.
    writeFileSync(
      join(repo, '.vor.yml'),
      'model: gpt-future\nmax_turns: 13\nproviders:\n  openai:\n    unsafe_reasoning_effort_override: future-1\n',
    );
    mkdirSync(join(repo, '.vor'), { recursive: true });
    writeFileSync(join(repo, '.vor/architecture.yml'), 'preset: hexagonal\nseverity: critical\n');
    writeFileSync(join(repo, '..', 'outside.yml'), 'max_turns: 7\n');
    try {
      const h = createHandlers(deps({ workspace: repo }));
      const inside = parse(await h.get_config({})) as {
        max_turns: number;
        providers: { openai: { unsafe_reasoning_effort_override?: string } };
        architecture: { enabled: boolean; preset: string; severity: string };
      };
      expect(inside.max_turns).toBe(13);
      expect(inside.providers.openai.unsafe_reasoning_effort_override).toBe('future-1');
      expect(inside.architecture.enabled).toBe(true);
      expect(inside.architecture.preset).toBe('hexagonal');
      expect(inside.architecture.severity).toBe('critical');
      // A '../' escape must not read outside.yml; it falls back to defaults (40).
      const escaped = parse(await h.get_config({ config_path: '../outside.yml' })) as {
        max_turns: number;
      };
      expect(escaped.max_turns).toBe(40);
    } finally {
      rmSync(join(repo, '..', 'outside.yml'), { force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keys history off the repo root when started in a subdirectory', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'vor-mcp-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    mkdirSync(join(repo, 'pkg', 'nested'), { recursive: true });
    try {
      const d = deps({ workspace: join(repo, 'pkg', 'nested') });
      await createHandlers(d).list_runs({});
      // Resolved to the repo root, not the nested subdirectory.
      expect(d.listRuns).toHaveBeenCalledWith(repoRoot(repo), expect.anything());
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('check_architecture runs deterministic repo scan, reports violations, and confines paths', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'vor-mcp-arch-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    mkdirSync(join(repo, 'src/domain'), { recursive: true });
    mkdirSync(join(repo, 'src/adapters/out'), { recursive: true });
    writeFileSync(join(repo, 'src/adapters/out/db.ts'), 'export const db = {};\n');
    writeFileSync(join(repo, 'src/domain/order.ts'), 'export const ok = 1;\n');
    writeFileSync(join(repo, '.vor.yml'), 'architecture:\n  enabled: true\n  preset: hexagonal\n');
    writeFileSync(join(repo, '..', 'outside-arch.yml'), 'preset: hexagonal\n');

    try {
      const h = createHandlers(deps({ workspace: repo }));

      const clean = parse(await h.check_architecture({})) as {
        passed: boolean;
        violations: unknown[];
      };
      expect(clean.passed).toBe(true);
      expect(clean.violations).toEqual([]);

      writeFileSync(
        join(repo, 'src/domain/order.ts'),
        "import { db } from '../adapters/out/db';\nexport const x = db;\n",
      );
      const dirty = parse(await h.check_architecture({})) as {
        passed: boolean;
        unclassified_files_count: number;
        stale_baseline_count: number;
        violations: Array<{ rule_id: string; fingerprint: string }>;
      };
      expect(dirty.passed).toBe(false);
      expect(dirty.violations[0]?.rule_id).toBe('arch:layer:domain-to-adapters_out');
      expect(dirty).not.toHaveProperty('all_fingerprints');
      expect(dirty.unclassified_files_count).toBe(0);
      expect(dirty.stale_baseline_count).toBe(0);

      const directScan = await runRepoArchitectureCheck({
        workspaceDir: repo,
        spec: resolveArchitectureSpec({
          enabled: true,
          preset: 'hexagonal',
          severity: 'important',
          llm_enforcement: true,
          deterministic_enforcement: true,
          ignore_tests: true,
        }),
      });
      saveArchBaseline(repo, '.vor/arch-baseline.json', [
        ...directScan.all_fingerprints,
        'stale-entry-1',
      ]);

      const suppressed = parse(await h.check_architecture({})) as {
        passed: boolean;
        suppressed_by_baseline: number;
        stale_baseline_count: number;
        violations: unknown[];
      };
      expect(suppressed.passed).toBe(true);
      expect(suppressed.suppressed_by_baseline).toBe(1);
      expect(suppressed.stale_baseline_count).toBe(1);
      expect(suppressed.violations).toEqual([]);

      const unbaselined = parse(await h.check_architecture({ use_baseline: false })) as {
        passed: boolean;
        suppressed_by_baseline: number;
        violations: Array<{ rule_id: string }>;
      };
      expect(unbaselined.passed).toBe(false);
      expect(unbaselined.suppressed_by_baseline).toBe(0);
      expect(unbaselined.violations[0]?.rule_id).toBe('arch:layer:domain-to-adapters_out');

      const escaped = await h.check_architecture({ arch_config_path: '../outside-arch.yml' });
      expect(escaped.isError).toBe(true);
    } finally {
      rmSync(join(repo, '..', 'outside-arch.yml'), { force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('list_references and read_reference load, cache, slice, and search configured docs', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'vor-mcp-refs-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'vor-mcp-refcache-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(
      join(repo, 'docs/api.md'),
      '# API Standards\nUse camelCase JSON.\nAlways paginate lists.\n',
    );
    writeFileSync(
      join(repo, '.vor.yml'),
      `references:\n  enabled: true\n  sources:\n    - docs/api.md\n  cache:\n    dir: "${cacheDir}"\n`,
    );

    try {
      const h = createHandlers(deps({ workspace: repo }));
      const listed = parse(await h.list_references({})) as {
        enabled: boolean;
        cache_stats: { misses: number; hits: number };
        docs: Array<{ id: string }>;
      };
      expect(listed.enabled).toBe(true);
      expect(listed.cache_stats.misses).toBe(1);
      expect(listed.docs[0]?.id).toBe('docs/api.md');

      const sliced = parse(
        await h.read_reference({ id: 'docs/api.md', start_line: 2, end_line: 3 }),
      ) as { content: string };
      expect(sliced.content).toBe('Use camelCase JSON.\nAlways paginate lists.');

      const searched = parse(await h.read_reference({ query: 'paginate' })) as {
        match_count: number;
        matches: Array<{ id: string; line: number }>;
      };
      expect(searched.match_count).toBe(1);
      expect(searched.matches[0]).toMatchObject({ id: 'docs/api.md', line: 3 });

      const bySection = parse(
        await h.read_reference({ id: 'docs/api.md', section: 'API Standards' }),
      ) as { returned_range: [number, number]; content: string };
      expect(bySection.returned_range).toEqual([1, 3]);
      expect(bySection.content).toContain('Always paginate lists.');

      const scopedSearch = parse(
        await h.read_reference({ id: 'docs/api.md', query: 'camelCase' }),
      ) as { id: string; match_count: number };
      expect(scopedSearch.id).toBe('docs/api.md');
      expect(scopedSearch.match_count).toBe(1);

      const sectionNoId = await h.read_reference({ section: 'API Standards' });
      expect(sectionNoId.isError).toBe(true);
      expect(sectionNoId.content[0]?.text).toContain("'section' requires 'id'");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('passes octokit through list_references and read_reference for github: sources', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'vor-mcp-gh-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'vor-mcp-ghcache-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(
      join(repo, '.vor.yml'),
      `references:\n  enabled: true\n  sources:\n    - github:acme/standards/docs/ddd.md@main\n  cache:\n    dir: "${cacheDir}"\n`,
    );

    const getContent = vi.fn(async () => ({
      data: {
        type: 'file',
        sha: 'blob1',
        content: Buffer.from('# Org DDD\nUse aggregates.\n', 'utf-8').toString('base64'),
        encoding: 'base64',
      },
    }));
    const octokit = { rest: { repos: { getContent } } } as unknown as Octokit;
    const remoteRepo = createOctokitRemoteRepoContent(octokit);

    try {
      const h = createHandlers(
        deps({
          workspace: repo,
          loadReferences: createReferenceLoader(),
          remoteRepo,
        }),
      );
      const listed = parse(await h.list_references({})) as {
        docs: Array<{ id: string; kind: string }>;
      };
      expect(listed.docs).toHaveLength(1);
      expect(listed.docs[0]).toMatchObject({
        id: 'github:acme/standards/docs/ddd.md',
        kind: 'github',
      });

      const read = parse(await h.read_reference({ id: 'github:acme/standards/docs/ddd.md' })) as {
        content: string;
      };
      expect(read.content).toContain('Use aggregates.');
      expect(getContent).toHaveBeenCalledTimes(1);

      await h.list_references({ refresh: true });
      expect(getContent).toHaveBeenCalledTimes(2);

      await h.read_reference({ id: 'github:acme/standards/docs/ddd.md', refresh: true });
      expect(getContent).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('list_workspaces returns default and allowlisted roots and enforces isolation', async () => {
    const repoA = mkdtempSync(join(tmpdir(), 'vor-mcp-multi-a-'));
    const repoB = mkdtempSync(join(tmpdir(), 'vor-mcp-multi-b-'));
    const outside = mkdtempSync(join(tmpdir(), 'vor-mcp-multi-out-'));
    execFileSync('git', ['init', '-q'], { cwd: repoA });
    execFileSync('git', ['init', '-q'], { cwd: repoB });
    writeFileSync(join(repoA, '.vor.yml'), 'max_turns: 11\n');
    writeFileSync(join(repoB, '.vor.yml'), 'max_turns: 22\n');

    try {
      const h = createHandlers(deps({ workspace: repoA, allowedWorkspaces: [repoA, repoB] }));
      const realA = realpathSync(repoA);
      const realB = realpathSync(repoB);

      const ws = parse(await h.list_workspaces({})) as {
        default_workspace: string;
        allowed_roots: string[];
      };
      expect(ws.default_workspace).toBe(realA);
      expect(ws.allowed_roots).toEqual([realA, realB]);

      const cfgA = parse(await h.get_config({})) as { max_turns: number };
      const cfgB = parse(await h.get_config({ workspace: repoB })) as { max_turns: number };
      expect(cfgA.max_turns).toBe(11);
      expect(cfgB.max_turns).toBe(22);

      const denied = await h.get_config({ workspace: outside });
      expect(denied.isError).toBe(true);
      expect(denied.content[0]!.text).toContain('outside the allowed workspace roots');
    } finally {
      rmSync(repoA, { recursive: true, force: true });
      rmSync(repoB, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('review_local_changes forwards provider and ollama_host overrides', async () => {
    const d = deps();
    const h = createHandlers(d);
    await h.review_local_changes({
      target: 'working-tree',
      provider: 'ollama',
      ollama_host: 'http://localhost:11434/v1',
    });
    expect(d.runLocalReview).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'ollama',
        ollamaHost: 'http://localhost:11434/v1',
      }),
    );
  });

  it('review_pr validates token/config, isolates temp dir, and defaults to dry_run: true', async () => {
    const captured: OrchestratorInput[] = [];
    const runOrchestrator = vi.fn(async (input: OrchestratorInput): Promise<OrchestratorOutput> => {
      captured.push(input);
      return {
        comment_count: 1,
        ended: 'summary_posted',
        turns: 3,
        cost_usd: 0.02,
        dry_run: input.dry_run,
        kept_comments: [
          {
            severity: 'important',
            file_path: 'src/x.ts',
            line: 5,
            side: 'RIGHT',
            category: 'security',
            title: 'SQL injection',
            why_it_matters: 'Unparameterized query.',
            confidence: 'high',
          },
        ],
      };
    });

    const missingToken = await createHandlers(deps({ githubToken: '', runOrchestrator })).review_pr(
      { owner: 'acme', repo: 'app', pull_number: 7 },
    );
    expect(missingToken.isError).toBe(true);
    expect(missingToken.content[0]!.text).toContain('GITHUB_TOKEN');

    const h = createHandlers(
      deps({
        githubToken: 'ghp_testtoken123456',
        anthropicApiKey: 'sk-ant-test',
        runOrchestrator,
      }),
    );

    const badCfg = await h.review_pr({
      owner: 'acme',
      repo: 'app',
      pull_number: 7,
      config_path: '../escape.yml',
    });
    expect(badCfg.isError).toBe(true);

    const res = await h.review_pr({
      owner: 'acme',
      repo: 'app',
      pull_number: 7,
      provider: 'anthropic',
    });
    expect(res.isError).toBeUndefined();
    const body = parse(res) as {
      owner: string;
      repo: string;
      pull_number: number;
      dry_run: boolean;
      findings: { title: string }[];
    };
    expect(body).toMatchObject({
      owner: 'acme',
      repo: 'app',
      pull_number: 7,
      dry_run: true,
    });
    expect(body.findings[0]!.title).toBe('SQL injection');
    expect(captured[0]!.dry_run).toBe(true);
    expect(existsSync(captured[0]!.workspace_dir)).toBe(false);

    await h.review_pr({
      owner: 'acme',
      repo: 'app',
      pull_number: 8,
      dry_run: false,
    });
    expect(captured[1]!.dry_run).toBe(false);

    const skippedHandler = createHandlers(
      deps({
        githubToken: 'ghp_testtoken123456',
        runOrchestrator: vi.fn(async () => ({
          comment_count: 0,
          ended: 'skipped_no_key_openai',
          turns: 0,
          cost_usd: 0,
          dry_run: true,
          kept_comments: [],
        })),
      }),
    );
    const skipped = await skippedHandler.review_pr({
      owner: 'acme',
      repo: 'app',
      pull_number: 9,
    });
    expect(skipped.isError).toBe(true);
    expect(skipped.content[0]!.text).toContain('OPENAI_API_KEY');
  });

  it('review_diff parses diff, serves files & config_yaml, validates paths, and cleans up', async () => {
    const sampleDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,3 @@',
      ' export function add(a: number, b: number) {',
      '+  console.log(a, b);',
      '   return a + b;',
      ' }',
      '',
    ].join('\n');

    let capturedWorkspace = '';
    let readFileText: string | null = null;
    let readConfigText: string | null = null;
    let capturedInput: OrchestratorInput | undefined;

    const runOrchestrator = vi.fn(async (input: OrchestratorInput): Promise<OrchestratorOutput> => {
      capturedInput = input;
      capturedWorkspace = input.workspace_dir;
      const sourceControl = input.ports?.sourceControl;
      expect(sourceControl).toBeDefined();
      expect(input.octokitFactory).toBeUndefined();
      readFileText = await sourceControl!.fileReader.read({
        owner: input.owner,
        repo: input.repo,
        path: 'src/app.ts',
        ref: 'remote-head',
      });
      readConfigText = await sourceControl!.fileReader.read({
        owner: input.owner,
        repo: input.repo,
        path: '.vor.yml',
        ref: 'remote-head',
      });
      return {
        comment_count: 1,
        ended: 'summary_posted',
        turns: 2,
        cost_usd: 0.01,
        dry_run: true,
        kept_comments: [],
      };
    });

    const h = createHandlers(deps({ runOrchestrator }));

    const noFiles = await h.review_diff({ diff: 'not a real unified diff' });
    expect(noFiles.isError).toBe(true);

    const traversal = await h.review_diff({
      diff: sampleDiff,
      files: { '../secret.txt': 'nope' },
    });
    expect(traversal.isError).toBe(true);
    expect(traversal.content[0]!.text).toContain('Invalid file path');

    const res = await h.review_diff({
      diff: sampleDiff,
      files: { 'src/app.ts': 'export function add(a: number, b: number) { return a + b; }\n' },
      config_yaml: 'max_turns: 5\n',
      title: 'Test diff',
    });
    expect(res.isError).toBeUndefined();
    const body = parse(res) as { files: number; additions: number; deletions: number };
    expect(body).toMatchObject({ files: 1, additions: 1, deletions: 0 });
    expect(readFileText).toContain('export function add');
    expect(readConfigText).toBe('max_turns: 5\n');
    expect(capturedInput?.ports?.referenceRemoteRepo).toBeNull();
    expect(existsSync(capturedWorkspace)).toBe(false);

    const remoteRepoStub: RemoteRepoContentPort = {
      getTree: vi.fn(async () => null),
      getFileContent: vi.fn(async () => null),
    };
    const createRemoteRepo = vi.fn(() => remoteRepoStub);
    await createHandlers(
      deps({ runOrchestrator, githubToken: 'ghp_test', createRemoteRepo }),
    ).review_diff({
      diff: sampleDiff,
      files: { 'src/app.ts': 'export function add(a: number, b: number) { return a + b; }\n' },
    });
    expect(createRemoteRepo).toHaveBeenCalledWith('ghp_test');
    expect(capturedInput?.ports?.referenceRemoteRepo).toBe(remoteRepoStub);

    const skippedHandler = createHandlers(
      deps({
        runOrchestrator: vi.fn(async () => ({
          comment_count: 0,
          ended: 'skipped_no_key_anthropic',
          turns: 0,
          cost_usd: 0,
          dry_run: true,
          kept_comments: [],
        })),
      }),
    );
    const skipped = await skippedHandler.review_diff({ diff: sampleDiff });
    expect(skipped.isError).toBe(true);
    expect(skipped.content[0]!.text).toContain('ANTHROPIC_API_KEY');
  });

  it('explain_architecture explains a file imports/layer/context and guards escaping paths', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'vor-mcp-explain-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    mkdirSync(join(repo, 'src/domain'), { recursive: true });
    mkdirSync(join(repo, 'src/adapters/out'), { recursive: true });
    writeFileSync(join(repo, 'src/adapters/out/db.ts'), 'export const db = {};\n');
    writeFileSync(
      join(repo, 'src/domain/order.ts'),
      "import { db } from '../adapters/out/db';\nexport const x = db;\n",
    );
    writeFileSync(join(repo, '.vor.yml'), 'architecture:\n  enabled: true\n  preset: hexagonal\n');

    try {
      const h = createHandlers(deps({ workspace: repo }));
      const explained = parse(await h.explain_architecture({ file: 'src/domain/order.ts' })) as {
        file_path: string;
        layer: { name: string } | null;
        imports: Array<{ target_layer: string | null; violations: Array<{ rule_id: string }> }>;
      };
      expect(explained.file_path).toBe('src/domain/order.ts');
      expect(explained.layer?.name).toBe('domain');
      expect(explained.imports[0]?.target_layer).toBe('adapters_out');
      expect(explained.imports[0]?.violations[0]?.rule_id).toBe(
        'arch:layer:domain-to-adapters_out',
      );

      const escaped = await h.explain_architecture({ file: '../outside.ts' });
      expect(escaped.isError).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('withholds server OLLAMA_API_KEY for untrusted client-supplied ollama_host', async () => {
    const sampleDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
    ].join('\n');
    const seenOrchestratorInputs: OrchestratorInput[] = [];
    const runOrchestrator = vi.fn(async (input: OrchestratorInput): Promise<OrchestratorOutput> => {
      seenOrchestratorInputs.push(input);
      return {
        comment_count: 0,
        ended: 'summary_posted',
        turns: 1,
        cost_usd: 0,
        dry_run: true,
        kept_comments: [],
      };
    });
    const runLocalReview = vi.fn(async () => record('ollama-run'));

    const h = createHandlers(
      deps({
        githubToken: 'ghp_test',
        ollamaApiKey: 'server-ollama-secret',
        ollamaHost: 'http://trusted.internal:11434',
        runOrchestrator,
        runLocalReview,
      }),
    );

    await h.review_diff({ diff: sampleDiff, ollama_host: 'http://127.0.0.1:9999/v1' });
    expect(seenOrchestratorInputs[0]?.ollama_host).toBe('http://127.0.0.1:9999/v1');
    expect(seenOrchestratorInputs[0]?.ollama_api_key).toBeUndefined();
    expect(seenOrchestratorInputs[0]?.allow_exec_scanners).toBe(false);

    await h.review_diff({ diff: sampleDiff });
    expect(seenOrchestratorInputs[1]?.ollama_host).toBe('http://trusted.internal:11434');
    expect(seenOrchestratorInputs[1]?.ollama_api_key).toBe('server-ollama-secret');

    await h.review_diff({ diff: sampleDiff, ollama_host: 'http://trusted.internal:11434/v1' });
    expect(seenOrchestratorInputs[2]?.ollama_api_key).toBe('server-ollama-secret');

    await h.review_diff({ diff: sampleDiff, ollama_host: 'https://ollama.com/v1' });
    expect(seenOrchestratorInputs[3]?.ollama_api_key).toBe('server-ollama-secret');

    await h.review_pr({
      owner: 'org',
      repo: 'app',
      pull_number: 1,
      ollama_host: 'http://127.0.0.1:9999/v1',
    });
    expect(seenOrchestratorInputs[4]?.ollama_host).toBe('http://127.0.0.1:9999/v1');
    expect(seenOrchestratorInputs[4]?.ollama_api_key).toBeUndefined();
    expect(seenOrchestratorInputs[4]?.allow_exec_scanners).toBe(false);

    await h.review_pr({ owner: 'org', repo: 'app', pull_number: 1 });
    expect(seenOrchestratorInputs[5]?.ollama_api_key).toBe('server-ollama-secret');

    await h.review_local_changes({ ollama_host: 'http://127.0.0.1:9999/v1' });
    expect(runLocalReview).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        ollamaHost: 'http://127.0.0.1:9999/v1',
        ollamaApiKey: '',
      }),
    );

    await h.review_local_changes({});
    expect(runLocalReview).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        ollamaHost: 'http://trusted.internal:11434',
        ollamaApiKey: 'server-ollama-secret',
      }),
    );

    await h.review_local_changes({ ollama_host: 'http://trusted.internal:11434/v1' });
    expect(runLocalReview).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        ollamaApiKey: 'server-ollama-secret',
      }),
    );

    await h.review_local_changes({ ollama_host: 'https://ollama.com/v1' });
    expect(runLocalReview).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        ollamaApiKey: 'server-ollama-secret',
      }),
    );
  });

  it('review_local_changes rejects an allowlisted subdirectory whose git root escapes', async () => {
    const parentRepo = mkdtempSync(join(tmpdir(), 'vor-mcp-parent-'));
    execFileSync('git', ['init', '-q'], { cwd: parentRepo });
    const child = join(parentRepo, 'subdir');
    mkdirSync(child, { recursive: true });
    try {
      const d = deps({ workspace: undefined, allowedWorkspaces: [child] });
      const h = createHandlers(d);
      const omitted = await h.review_local_changes({});
      expect(omitted.isError).toBe(true);
      expect(omitted.content[0]!.text).toMatch(/outside the allowed workspace roots/i);
      const explicit = await h.review_local_changes({ workspace: child });
      expect(explicit.isError).toBe(true);
      expect(explicit.content[0]!.text).toMatch(/outside the allowed workspace roots/i);
      expect(d.runLocalReview).not.toHaveBeenCalled();
    } finally {
      rmSync(parentRepo, { recursive: true, force: true });
    }
  });

  it('buildMcpServer uses packageVersion() and registers explain_architecture', () => {
    const server = buildMcpServer(deps());
    const serverInfo = (
      server as unknown as {
        server?: { _serverInfo?: { name: string; version: string } };
        _registeredTools?: Record<string, unknown>;
      }
    ).server?._serverInfo;
    expect(serverInfo?.name).toBe('vor');
    expect(serverInfo?.version).toBe(packageVersion());
    const registered = (server as unknown as { _registeredTools?: Record<string, unknown> })
      ._registeredTools;
    expect(registered).toHaveProperty('explain_architecture');
  });

  it('delegates temp workspace lifecycle to TempWorkspacePort and cleans up on errors', async () => {
    const sampleDiff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
    ].join('\n');
    const created: string[] = [];
    const written: Array<Record<string, string>> = [];
    const cleaned: string[] = [];
    const tempWorkspace: TempWorkspacePort = {
      create(prefix: string) {
        const dir = `/virtual/${prefix}${created.length}`;
        created.push(dir);
        return {
          dir,
          writeFiles(files) {
            written.push(Object.fromEntries(files.entries()));
          },
          cleanup() {
            cleaned.push(dir);
          },
        };
      },
    };
    const failingOrchestrator = vi.fn(async (): Promise<OrchestratorOutput> => {
      throw new Error('orchestrator boom');
    });
    const h = createHandlers(
      deps({
        githubToken: 'ghp_test',
        tempWorkspace,
        runOrchestrator: failingOrchestrator,
      }),
    );

    const prRes = await h.review_pr({ owner: 'acme', repo: 'app', pull_number: 1 });
    expect(prRes.isError).toBe(true);
    expect(prRes.content[0]!.text).toContain('orchestrator boom');
    expect(created[0]).toBe('/virtual/vor-mcp-pr-0');
    expect(cleaned).toEqual(['/virtual/vor-mcp-pr-0']);

    const diffRes = await h.review_diff({
      diff: sampleDiff,
      files: { 'src/a.ts': 'export const a = 2;\n' },
      config_yaml: 'max_turns: 4\n',
    });
    expect(diffRes.isError).toBe(true);
    expect(diffRes.content[0]!.text).toContain('orchestrator boom');
    expect(created[1]).toBe('/virtual/vor-mcp-diff-1');
    expect(written[0]).toEqual({
      'src/a.ts': 'export const a = 2;\n',
      '.vor.yml': 'max_turns: 4\n',
    });
    expect(cleaned).toEqual(['/virtual/vor-mcp-pr-0', '/virtual/vor-mcp-diff-1']);
  });

  it('redacts registered secrets from MCP tool error messages', async () => {
    const secret = 'mcp-secret-token-value-123456';
    registerSecret(secret);
    try {
      const h = createHandlers(
        deps({
          runLocalReview: vi.fn(async () => {
            throw new Error(`provider failed with ${secret}`);
          }),
        }),
      );
      const res = await h.review_local_changes({});
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).not.toContain(secret);
      expect(res.content[0]!.text).toContain('***');
    } finally {
      _clearRegisteredSecrets();
    }
  });
});
