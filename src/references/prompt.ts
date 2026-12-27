/**
 * Byte-deterministic prompt rendering for reference documentation & standards.
 *
 * IMPORTANT for LLM prompt caching (Anthropic `cache_control` + OpenAI prefix
 * caching): NEVER embed timestamps, fetch durations, or cache hit/miss counts
 * inside this output — the rendered section must stay byte-identical across
 * turns and runs whenever the reference corpus hasn't changed.
 */

import type { LoadedReferenceCorpus, LoadedReferenceDoc } from '../ports/references.js';

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * Demotes Markdown ATX headings inside untrusted external docs by 3 levels
 * (capped at h6) outside fenced code blocks, and escapes closing boundary tags,
 * preventing external documents from spoofing top-level prompt sections.
 */
function sanitizeExternalDocContent(content: string): string {
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  const out: string[] = [];

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (fenceChar !== null) {
      const closeRe = fenceChar === '`' ? /^(`{3,})$/ : /^(~{3,})$/;
      const closeMatch = closeRe.exec(trimmed);
      if (closeMatch && closeMatch[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      out.push(line.replace(/<\/reference_doc>/gi, '&lt;/reference_doc&gt;'));
      continue;
    }

    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = openMatch[2]!;
      if (!(marker[0] === '`' && info.includes('`'))) {
        fenceChar = marker[0] === '~' ? '~' : '`';
        fenceLen = marker.length;
        out.push(line.replace(/<\/reference_doc>/gi, '&lt;/reference_doc&gt;'));
        continue;
      }
    }

    const demoted = line.replace(
      /^(\s*)(#{1,6})(\s+)/,
      (_m, indent: string, hashes: string, ws: string) => {
        const level = Math.min(6, hashes.length + 3);
        return `${indent}${'#'.repeat(level)}${ws}`;
      },
    );
    out.push(demoted.replace(/<\/reference_doc>/gi, '&lt;/reference_doc&gt;'));
  }

  return out.join('\n');
}

function inlineDocStabilityRank(doc: LoadedReferenceDoc): number {
  // Unscoped docs stay in the cacheable prefix ahead of PR-scoped `applies_to` docs.
  const scopeOffset = doc.applies_to && doc.applies_to.length > 0 ? 4 : 0;
  if (doc.kind === 'url') return scopeOffset + 0;
  if (doc.kind === 'github') {
    const atIdx = doc.source.lastIndexOf('@');
    const ref = atIdx > 0 ? doc.source.slice(atIdx + 1) : 'HEAD';
    // Commit SHAs and explicit version tags are immutable, so place them ahead
    // of floating branch refs and PR-mutable repository files.
    const isPinned = /^[0-9a-f]{7,40}$/i.test(ref) || /^v?\d+\.\d+/.test(ref);
    return scopeOffset + (isPinned ? 1 : 2);
  }
  return scopeOffset + 3;
}

/**
 * Render only the inline reference blocks in stability order (`url` -> pinned
 * `github:` -> floating `github:` -> `repo`). Shared with the loader to compute
 * `prompt_digest` strictly from rendered inline bytes without counting
 * un-inlined `on_demand` document bodies.
 */
export function renderInlineReferenceBlocks(inlineDocs: readonly LoadedReferenceDoc[]): string {
  if (inlineDocs.length === 0) return '';
  const ordered = inlineDocs
    .map((doc, idx) => ({ doc, idx, rank: inlineDocStabilityRank(doc) }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((item) => item.doc);

  const lines: string[] = [];
  for (const doc of ordered) {
    if (doc.kind === 'url' || doc.kind === 'github') {
      lines.push(
        '',
        `#### ${doc.title} (\`${doc.id}\`)`,
        '',
        `<reference_doc id="${escapeXmlAttr(doc.id)}" source="${escapeXmlAttr(doc.source)}">`,
        sanitizeExternalDocContent(doc.content),
        '</reference_doc>',
      );
    } else {
      lines.push('', `#### ${doc.title} (\`${doc.id}\`)`, '', doc.content);
    }
  }
  return lines.join('\n');
}

export function renderReferencesPrompt(corpus: LoadedReferenceCorpus): string | null {
  if (corpus.docs.length === 0) return null;

  const lines: string[] = [
    '### Reference documentation & standards',
    '',
    'Follow these authoritative team/organization standards when reviewing changes. Explicitly configured reference rules here (including naming, typing, comment, documentation, or formatting rules) apply even if general style/docs focus is off. Before calling `post_summary`, check EVERY rule/standard below one by one in your working notes (marking each N/A, compliant, or VIOLATION) against changed file paths/names, newly added types/classes/functions/tests (modifiers, annotations, visibility/access control, return/parameter type annotations, doc comments, platform guards, and test structure/attributes), and added lines. Only flag violations introduced or worsened by this PR\'s changed (`+`/`-`) lines — never flag pre-existing code on unchanged context lines. Do NOT waive or rationalize away a verified violation introduced by the PR (e.g. calling a `pub` symbol "internal" or skipping rules because you already posted bug/dead-code comments in that file) unless the rule text itself states that exemption. For filename/path rules, anchor the comment to the first reviewable line of that file (or its primary declaration line). For line-length or formatting limits mandated here, inspect long added lines and consolidate multiple offending lines in the same file into ONE comment listing every offending line number. When multiple rules or sub-rules fail on the SAME line/statement or newly added symbol (e.g. a single call violating both a secret-source and TTL rule, or a new class missing multiple required modifiers), ALWAYS consolidate them into ONE comment on that line/symbol that explicitly names every violated rule and concrete fix — never post two separate comments on the same line. Violations of explicitly configured Reference rules must be rated at least `minor` (never `nit`) so they are not dropped by the default severity floor. Always cite the exact document ID in brackets (e.g. `[auth-token-standard]`), along with any ADR/rule identifier inside the document, in your finding `title` or `why_it_matters`.',
  ];

  const inlineRendered = renderInlineReferenceBlocks(corpus.inline_docs);
  if (inlineRendered) {
    lines.push(inlineRendered);
  }

  if (corpus.on_demand_docs.length > 0) {
    lines.push(
      '',
      '#### Additional reference docs (on-demand via `read_reference_doc`)',
      '',
      'These documents exceeded the inline prompt budget or are marked on-demand. Whenever a change touches their domain, call `read_reference_doc({ id })`, `read_reference_doc({ id, section })`, `read_reference_doc({ id, query })`, or `read_reference_doc({ query })` to verify compliance:',
      '',
      '| ID | Title | Size | Key sections |',
      '|---|---|---|---|',
    );
    for (const doc of corpus.on_demand_docs) {
      const sizeKb = `${Math.max(1, Math.round(doc.byte_length / 1024))} KB`;
      const sections =
        doc.sections && doc.sections.length > 0
          ? doc.sections
              .slice(0, 6)
              .map((s) => `${s.title} (L${s.start_line}-${s.end_line})`)
              .join(', ')
          : doc.headings.length > 0
            ? doc.headings.slice(0, 4).join(', ')
            : '—';
      lines.push(
        `| \`${escapeMarkdownTableCell(doc.id)}\` | ${escapeMarkdownTableCell(doc.title)} | ${sizeKb} | ${escapeMarkdownTableCell(sections)} |`,
      );
    }
  }

  return lines.join('\n');
}
