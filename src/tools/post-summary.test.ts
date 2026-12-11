import { describe, expect, it } from 'vitest';
import { recordHeadRead } from '../agent/run-context.js';
import { makePostSummaryTool } from './post-summary.js';
import { buildFakeDeps, callTool, getResultJson, makeFile } from './test-helpers.js';

describe('post_summary tool', () => {
  it('accepts a comment-assessment summary', async () => {
    const deps = buildFakeDeps();
    const tool = makePostSummaryTool(deps);
    const result = await callTool(tool, {
      strengths: ['Tests cover the new edge case clearly.'],
      assessment: 'comment',
      assessment_reasoning: 'A small observation but nothing blocking the merge.',
    });
    const json = getResultJson(result) as { accepted: boolean };
    expect(json.accepted).toBe(true);
    expect(deps.aggregator.hasSummary()).toBe(true);
  });

  it('rejects second call', async () => {
    const deps = buildFakeDeps();
    const tool = makePostSummaryTool(deps);
    await callTool(tool, {
      strengths: ['Good naming throughout.'],
      assessment: 'comment',
      assessment_reasoning: 'Looks fine overall, no concerns.',
    });
    const second = await callTool(tool, {
      strengths: ['Second attempt strength here.'],
      assessment: 'approve',
      assessment_reasoning: 'Trying again, but this should fail.',
    });
    const json = getResultJson(second) as { accepted: boolean; reason: string };
    expect(json.accepted).toBe(false);
    expect(json.reason).toContain('only be called once');
  });

  it('rejects request_changes without critical/important', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostSummaryTool(deps);
    const result = await callTool(tool, {
      strengths: ['Concise commit messages explain the intent well.'],
      assessment: 'request_changes',
      assessment_reasoning: 'Want changes but only have minor findings.',
    });
    const json = getResultJson(result) as { accepted: boolean; reason: string };
    expect(json.accepted).toBe(false);
    expect(json.reason).toContain('request_changes');
  });

  it('accepts request_changes when critical was posted', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    deps.aggregator.addComment({
      severity: 'critical',
      file_path: 'src/foo.ts',
      line: 10,
      side: 'RIGHT',
      category: 'bug',
      title: 't',
      why_it_matters: 'why',
      confidence: 'high',
    });
    const tool = makePostSummaryTool(deps);
    const result = await callTool(tool, {
      strengths: ['The intent is clear from the PR description and commit history.'],
      assessment: 'request_changes',
      assessment_reasoning: 'Found a critical bug that needs to be fixed before merge.',
    });
    const json = getResultJson(result) as { accepted: boolean };
    expect(json.accepted).toBe(true);
  });

  it('rejects post_summary ONCE when readRanges.size > 0 and another reviewable file is unread', async () => {
    const deps = buildFakeDeps({
      files: [
        makeFile({ path: 'src/a.ts' }),
        makeFile({ path: 'src/b.ts' }),
        makeFile({ path: 'assets/logo.png', is_binary: true }),
        makeFile({ path: 'dist/bundle.js', is_generated: true }),
        makeFile({ path: 'src/deleted.ts', status: 'removed', reviewable_lines: [] }),
      ],
    });
    recordHeadRead(deps.runContext, 'src/a.ts', 1, 20);
    const tool = makePostSummaryTool(deps);

    const first = await callTool(tool, {
      strengths: ['Clean modular structure in a.ts.'],
      assessment: 'comment',
      assessment_reasoning: 'Initial check completed on a.ts before checking sibling files.',
    });
    const firstJson = getResultJson(first) as {
      accepted: boolean;
      unread_paths?: string[];
      reason?: string;
    };
    expect(firstJson.accepted).toBe(false);
    expect(firstJson.unread_paths).toEqual(['src/b.ts']);
    expect((firstJson as { hint?: string }).hint).toContain('configured Reference rules');
    expect(deps.aggregator.hasSummary()).toBe(false);

    // Second call must succeed even if b.ts was still not read (one-shot guard).
    const second = await callTool(tool, {
      strengths: ['Clean modular structure in a.ts.'],
      assessment: 'comment',
      assessment_reasoning: 'Proceeding with summary after acknowledging remaining file coverage.',
    });
    const secondJson = getResultJson(second) as { accepted: boolean };
    expect(secondJson.accepted).toBe(true);
    expect(deps.aggregator.hasSummary()).toBe(true);
  });

  it('skips unread-file guard when readRanges is empty, wrapUpRequested is true, or files are skipped/commented/unreviewed', async () => {
    // 1. wrapUpRequested = true bypasses guard
    const depsWrap = buildFakeDeps({
      files: [makeFile({ path: 'src/a.ts' }), makeFile({ path: 'src/b.ts' })],
    });
    recordHeadRead(depsWrap.runContext, 'src/a.ts', 1, 20);
    depsWrap.runContext.wrapUpRequested = true;
    const wrapRes = getResultJson(
      await callTool(makePostSummaryTool(depsWrap), {
        strengths: ['Good structure in a.ts.'],
        assessment: 'comment',
        assessment_reasoning: 'Wrapping up review within configured budget constraints.',
      }),
    ) as { accepted: boolean };
    expect(wrapRes.accepted).toBe(true);

    // 2. skipped, commented, and unreviewed_paths count as covered
    const depsCovered = buildFakeDeps({
      files: [
        makeFile({ path: 'src/a.ts' }),
        makeFile({ path: 'src/b.ts' }),
        makeFile({ path: 'src/c.ts' }),
        makeFile({ path: 'src/d.ts' }),
      ],
    });
    recordHeadRead(depsCovered.runContext, 'src/a.ts', 1, 20);
    depsCovered.aggregator.addSkipped({ file_path: 'src/b.ts', reason: 'no-issues' });
    depsCovered.aggregator.addComment({
      severity: 'minor',
      file_path: 'src/c.ts',
      line: 10,
      side: 'RIGHT',
      category: 'bug',
      title: 'Check edge case',
      why_it_matters: 'Avoids null dereference.',
      confidence: 'high',
    });
    const coveredRes = getResultJson(
      await callTool(makePostSummaryTool(depsCovered), {
        strengths: ['All changed files accounted for clearly.'],
        assessment: 'comment',
        assessment_reasoning: 'Reviewed a.ts and c.ts, skipped b.ts, marked d.ts unreviewed.',
        unreviewed_paths: ['src/d.ts'],
      }),
    ) as { accepted: boolean };
    expect(coveredRes.accepted).toBe(true);
  });
});
