import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../references/cache.js';
import type { LoadedReferenceCorpus } from '../references/loader.js';
import { makeReadReferenceDocTool } from './read-reference-doc.js';
import { buildFakeDeps, callTool, getResultJson, getResultText } from './test-helpers.js';

function makeCorpus(): LoadedReferenceCorpus {
  const c1 = '# API Standards\nUse versioned routes.\nReturn RFC 7807 errors.';
  const c2 = '# DDD Rules\nProtect aggregate invariants.\nUse value objects for money.';
  return {
    docs: [
      {
        id: 'api',
        title: 'API Standards',
        source: 'docs/api.md',
        kind: 'repo',
        placement: 'inline',
        content: c1,
        byte_length: Buffer.byteLength(c1),
        content_sha256: sha256Hex(c1),
        headings: ['API Standards'],
        truncated: false,
        cache_status: 'hit',
      },
      {
        id: 'ddd',
        title: 'DDD Rules',
        source: 'docs/ddd.md',
        kind: 'repo',
        placement: 'on_demand',
        content: c2,
        byte_length: Buffer.byteLength(c2),
        content_sha256: sha256Hex(c2),
        headings: ['DDD Rules'],
        truncated: false,
        cache_status: 'hit',
      },
    ],
    inline_docs: [],
    on_demand_docs: [],
    total_inline_bytes: 0,
    total_bytes: Buffer.byteLength(c1) + Buffer.byteLength(c2),
    corpus_digest: 'digest123',
    cache_dir: '/tmp/cache',
    cache_stats: { hits: 2, revalidated: 0, misses: 0, stale_fallbacks: 0, uncached: 0 },
    warnings: [],
  };
}

describe('read_reference_doc tool', () => {
  it('lists catalog when called with empty args, reads slice by id, and searches by query', async () => {
    const tool = makeReadReferenceDocTool({
      ...buildFakeDeps(),
      references: makeCorpus(),
    });

    const listRes = getResultJson(await callTool(tool, {})) as {
      total_docs: number;
      docs: Array<{ id: string }>;
    };
    expect(listRes.total_docs).toBe(2);
    expect(listRes.docs.map((d) => d.id)).toEqual(['api', 'ddd']);

    const sliceRes = getResultJson(
      await callTool(tool, { id: 'ddd', start_line: 2, end_line: 2 }),
    ) as { content: string; returned_range: [number, number] };
    expect(sliceRes.content).toBe('Protect aggregate invariants.');
    expect(sliceRes.returned_range).toEqual([2, 2]);

    const queryRes = getResultJson(await callTool(tool, { query: 'RFC 7807' })) as {
      match_count: number;
      matches: Array<{ id: string; line: number }>;
    };
    expect(queryRes.match_count).toBe(1);
    expect(queryRes.matches[0]).toMatchObject({ id: 'api', line: 3 });

    const missing = await callTool(tool, { id: 'nope' });
    expect(getResultText(missing)).toContain('Available IDs: api, ddd');
  });

  it('returns in_system_prompt pointer for inline docs without consuming byte budget', async () => {
    const deps = { ...buildFakeDeps(), references: makeCorpus() };
    const tool = makeReadReferenceDocTool(deps);

    const inlineRes = getResultJson(await callTool(tool, { id: 'api' })) as {
      ok: boolean;
      id: string;
      in_system_prompt: boolean;
    };
    expect(inlineRes).toMatchObject({ ok: true, id: 'api', in_system_prompt: true });
    expect(deps.runContext.referenceBytesRead).toBe(0);
  });

  it('caps slice size and cumulative bytes read across the run', async () => {
    const hugeLines = Array.from(
      { length: 150 },
      (_, i) => `row ${i + 1}: ${'x'.repeat(200)}`,
    ).join('\n');
    const corpus = makeCorpus();
    const doc = corpus.docs[1]!;
    doc.content = hugeLines;
    doc.byte_length = Buffer.byteLength(hugeLines, 'utf-8');
    corpus.on_demand_docs = [doc];

    const deps = { ...buildFakeDeps(), references: corpus };
    const tool = makeReadReferenceDocTool(deps);

    for (let i = 0; i < 4; i++) {
      const res = getResultJson(await callTool(tool, { id: 'ddd', start_line: 1 })) as {
        ok: boolean;
        content: string;
      };
      expect(res.ok).toBe(true);
      expect(Buffer.byteLength(res.content, 'utf-8')).toBeLessThanOrEqual(8_192);
    }
    expect(deps.runContext.referenceBytesRead).toBeLessThanOrEqual(32_768);
    expect(deps.runContext.referenceBytesRead).toBeGreaterThan(24_000);

    // Exhaust any tiny remaining byte slack (< 1 KB) and confirm next read is rejected.
    let exhausted = (await callTool(tool, { id: 'ddd', start_line: 1 })) as { isError?: boolean };
    if (!exhausted.isError) {
      exhausted = (await callTool(tool, { id: 'ddd', start_line: 1 })) as { isError?: boolean };
    }
    expect(exhausted.isError).toBe(true);
    expect(getResultText(exhausted)).toContain('budget exhausted');
    expect(deps.runContext.referenceBytesRead).toBeLessThanOrEqual(32_768);
  });

  it('supports `section` jumping and combined `id + query` filtering', async () => {
    const dddContent = [
      '# DDD Rules',
      'High-level summary.',
      '## Aggregates',
      'Protect aggregate invariants.',
      '## Value Objects',
      'Use immutable value objects for money.',
    ].join('\n');
    const corpus = makeCorpus();
    corpus.docs[1]!.content = dddContent;
    corpus.docs[1]!.byte_length = Buffer.byteLength(dddContent, 'utf-8');

    const deps = { ...buildFakeDeps(), references: corpus };
    const tool = makeReadReferenceDocTool(deps);

    const secRes = getResultJson(await callTool(tool, { id: 'ddd', section: 'Value Objects' })) as {
      ok: boolean;
      returned_range: [number, number];
      content: string;
    };
    expect(secRes.ok).toBe(true);
    expect(secRes.returned_range).toEqual([5, 6]);
    expect(secRes.content).toContain('Use immutable value objects for money.');
    expect(deps.runContext.referenceBytesRead).toBeGreaterThan(0);

    // Combined `id + query` restricts search to the named doc instead of reading slices or searching all docs.
    const idQueryRes = getResultJson(await callTool(tool, { id: 'ddd', query: 'RFC 7807' })) as {
      id: string;
      match_count: number;
      matches: unknown[];
    };
    expect(idQueryRes.id).toBe('ddd');
    expect(idQueryRes.match_count).toBe(0);

    const idQueryHit = getResultJson(
      await callTool(tool, { id: 'ddd', query: 'aggregate invariants' }),
    ) as { id: string; match_count: number; matches: Array<{ id: string; section?: string }> };
    expect(idQueryHit.match_count).toBe(1);
    expect(idQueryHit.matches[0]).toMatchObject({ id: 'ddd', section: 'Aggregates' });

    const missingIdQuery = await callTool(tool, { id: 'unknown', query: 'anything' });
    expect((missingIdQuery as { isError?: boolean }).isError).toBe(true);
    expect(getResultText(missingIdQuery)).toContain('Available IDs: api, ddd');

    const sectionNoId = await callTool(tool, { section: 'Aggregates' });
    expect((sectionNoId as { isError?: boolean }).isError).toBe(true);
    expect(getResultText(sectionNoId)).toContain("'section' requires 'id'");
  });

  it('tracks on-demand doc IDs returned by global query searches without recording inline docs', async () => {
    const deps = { ...buildFakeDeps(), references: makeCorpus() };
    const tool = makeReadReferenceDocTool(deps);

    await callTool(tool, { query: 'value objects' });
    expect([...deps.runContext.referenceDocIdsRead]).toEqual(['ddd']);

    await callTool(tool, { query: 'RFC 7807' });
    expect([...deps.runContext.referenceDocIdsRead]).toEqual(['ddd']);
  });
});
