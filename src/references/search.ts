/**
 * Pure catalog, line-sliced reading, and keyword search over a pre-loaded
 * {@link LoadedReferenceCorpus}. Shared between the agent's `read_reference_doc`
 * tool and the MCP server's `read_reference` tool with zero disk/network I/O.
 */

import type { LoadedReferenceCorpus, LoadedReferenceDoc } from '../ports/references.js';
import { extractDocumentSections, truncateUtf8Bytes, type DocumentSection } from './text.js';

const DEFAULT_SLICE_LINES = 120;
const MAX_SLICE_BYTES = 8_192;
const DEFAULT_MAX_SEARCH_HITS = 15;
const DEFAULT_MAX_HITS_PER_DOC = 3;
const MAX_CATALOG_SECTIONS = 12;
const MAX_SNIPPET_CHARS = 500;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

export interface ReferenceCatalogItem {
  id: string;
  title: string;
  kind: 'repo' | 'url' | 'github';
  placement: 'inline' | 'on_demand';
  byte_length: number;
  headings: string[];
  sections?: DocumentSection[];
  total_sections?: number;
  sections_truncated?: boolean;
  applies_to?: string[];
}

export type ReadReferenceSliceResult =
  | {
      ok: true;
      id: string;
      title: string;
      source: string;
      kind: 'repo' | 'url' | 'github';
      total_lines: number;
      returned_range: [number, number];
      truncated: boolean;
      content: string;
    }
  | {
      ok: false;
      error: string;
      available_ids: string[];
    };

export interface ReferenceSearchHit {
  id: string;
  title: string;
  placement: 'inline' | 'on_demand';
  section?: string;
  line: number;
  start_line: number;
  end_line: number;
  score: number;
  excerpt: string;
  snippet: string;
}

export interface SearchReferenceOptions {
  maxMatches?: number;
  id?: string;
  maxPerDoc?: number;
}

export function listReferenceCatalog(corpus: LoadedReferenceCorpus): ReferenceCatalogItem[] {
  return corpus.docs.map((d) => ({
    id: d.id,
    title: d.title,
    kind: d.kind,
    placement: d.placement,
    byte_length: d.byte_length,
    headings: d.headings,
    ...(d.sections && d.sections.length > 0
      ? {
          sections: d.sections.slice(0, MAX_CATALOG_SECTIONS),
          ...(d.sections.length > MAX_CATALOG_SECTIONS
            ? { total_sections: d.sections.length, sections_truncated: true }
            : {}),
        }
      : {}),
    ...(d.applies_to && d.applies_to.length > 0 ? { applies_to: d.applies_to } : {}),
  }));
}

export function readReferenceSlice(
  corpus: LoadedReferenceCorpus,
  opts: { id: string; start_line?: number; end_line?: number; max_bytes?: number },
): ReadReferenceSliceResult {
  const doc = corpus.docs.find((d) => d.id === opts.id);
  if (!doc) {
    return {
      ok: false,
      error: `Reference document '${opts.id}' was not found.`,
      available_ids: corpus.docs.map((d) => d.id),
    };
  }

  const lines = doc.content.split('\n');
  const totalLines = lines.length;
  const start = Math.max(1, opts.start_line ?? 1);
  if (start > totalLines) {
    return {
      ok: true,
      id: doc.id,
      title: doc.title,
      source: doc.source,
      kind: doc.kind,
      total_lines: totalLines,
      returned_range: [start, start],
      truncated: false,
      content: '',
    };
  }

  const requestedEnd = opts.end_line ?? start + DEFAULT_SLICE_LINES - 1;
  const hardEnd = Math.min(totalLines, Math.max(start, requestedEnd));

  const sliceMaxBytes =
    opts.max_bytes !== undefined
      ? Math.min(MAX_SLICE_BYTES, Math.max(1, opts.max_bytes))
      : MAX_SLICE_BYTES;
  const kept: string[] = [];
  let byteCount = 0;
  // Tracks the last kept line; initialized to `start - 1` (not `start`) because
  // an empty keep clamps to `start` via `Math.max(start, actualEnd)`, while keeping
  // a single truncated first line (`kept.length === 0`) sets `actualEnd = start`.
  let actualEnd = start - 1;
  // `truncated` signals unread content remains (either default slicing stopped
  // before `totalLines` or `sliceMaxBytes` cut output short). Clamping an
  // explicit `end_line > totalLines` reaches EOF (`returned_range[1] === total_lines`),
  // so it is not marked truncated unless `sliceMaxBytes` stops the loop early.
  let truncated = opts.end_line === undefined && hardEnd < totalLines;

  for (let ln = start; ln <= hardEnd; ln++) {
    const lineText = lines[ln - 1] ?? '';
    const lineBytes = Buffer.byteLength(lineText, 'utf-8') + (kept.length > 0 ? 1 : 0);
    if (byteCount + lineBytes > sliceMaxBytes) {
      if (kept.length === 0) {
        kept.push(truncateUtf8Bytes(lineText, sliceMaxBytes).content);
        actualEnd = ln;
      }
      truncated = true;
      break;
    }
    kept.push(lineText);
    byteCount += lineBytes;
    actualEnd = ln;
  }

  return {
    ok: true,
    id: doc.id,
    title: doc.title,
    source: doc.source,
    kind: doc.kind,
    total_lines: totalLines,
    returned_range: [start, Math.max(start, actualEnd)],
    truncated,
    content: kept.join('\n'),
  };
}

function getDocSections(doc: LoadedReferenceDoc): DocumentSection[] {
  return doc.sections && doc.sections.length > 0
    ? doc.sections
    : extractDocumentSections(doc.content, doc.source);
}

export function readReferenceSection(
  corpus: LoadedReferenceCorpus,
  opts: { id: string; section: string; max_bytes?: number },
): ReadReferenceSliceResult {
  const doc = corpus.docs.find((d) => d.id === opts.id);
  if (!doc) {
    return {
      ok: false,
      error: `Reference document '${opts.id}' was not found.`,
      available_ids: corpus.docs.map((d) => d.id),
    };
  }

  const sections = getDocSections(doc);
  const needle = opts.section.trim().toLowerCase();
  const match =
    sections.find((s) => s.title.toLowerCase() === needle) ??
    sections.find((s) => s.title.toLowerCase().includes(needle));

  if (!match) {
    const preview = sections
      .slice(0, 12)
      .map((s) => `'${s.title}'`)
      .join(', ');
    const detail =
      sections.length > 0
        ? `Available sections: ${preview}${sections.length > 12 ? ', ...' : ''}.`
        : 'This document has no indexed section headings.';
    return {
      ok: false,
      error: `Section '${opts.section}' was not found in '${doc.id}'. ${detail}`,
      available_ids: corpus.docs.map((d) => d.id),
    };
  }

  return readReferenceSlice(corpus, {
    id: doc.id,
    start_line: match.start_line,
    end_line: match.end_line,
    ...(opts.max_bytes !== undefined ? { max_bytes: opts.max_bytes } : {}),
  });
}

function tokenizeSearchText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

interface SearchUnit {
  doc: LoadedReferenceDoc;
  lines: readonly string[];
  section?: string;
  start_line: number;
  end_line: number;
  bodyTokens: string[];
  titleTokens: string[];
  tokenFreq: Map<string, number>;
  uniqueTokens: string[];
  fullLower: string;
  titleLower: string;
  dl: number;
}

function buildSearchUnits(doc: LoadedReferenceDoc): SearchUnit[] {
  const lines = doc.content.split('\n');
  const totalLines = lines.length;
  const sections = getDocSections(doc);
  const ranges: Array<{ section?: string; start_line: number; end_line: number }> = [];

  if (sections.length === 0) {
    ranges.push({ start_line: 1, end_line: totalLines });
  } else {
    const firstStart = sections[0]!.start_line;
    if (firstStart > 1 && lines.slice(0, firstStart - 1).some((l) => l.trim().length > 0)) {
      ranges.push({ start_line: 1, end_line: firstStart - 1 });
    }
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i]!;
      // Partition search units at child section starts so body lines inside nested
      // headings are scored once under their tightest enclosing heading rather than
      // duplicated under every ancestor H1/H2 wrapper.
      const nextStart = i + 1 < sections.length ? sections[i + 1]!.start_line : totalLines + 1;
      const ownEnd = Math.min(s.end_line, Math.max(s.start_line, nextStart - 1));
      ranges.push({ section: s.title, start_line: s.start_line, end_line: ownEnd });
    }
  }

  const docTitleTokens = tokenizeSearchText(doc.title);
  return ranges.map((r) => {
    const sliceText = lines.slice(r.start_line - 1, r.end_line).join('\n');
    const bodyTokens = tokenizeSearchText(sliceText);
    const titleTokens = [...docTitleTokens, ...(r.section ? tokenizeSearchText(r.section) : [])];
    const tokenFreq = new Map<string, number>();
    for (const tok of bodyTokens) {
      tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 1);
    }
    for (const tok of titleTokens) {
      tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 2);
    }
    const titleLower = `${doc.title}\n${r.section ?? ''}`.toLowerCase();
    const fullLower = `${titleLower}\n${sliceText}`.toLowerCase();
    return {
      doc,
      lines,
      ...(r.section ? { section: r.section } : {}),
      start_line: r.start_line,
      end_line: r.end_line,
      bodyTokens,
      titleTokens,
      tokenFreq,
      uniqueTokens: [...tokenFreq.keys()],
      fullLower,
      titleLower,
      dl: bodyTokens.length + titleTokens.length * 2,
    };
  });
}

function tokenUnitFrequency(unit: SearchUnit, queryToken: string): number {
  const exact = unit.tokenFreq.get(queryToken) ?? 0;
  if (exact > 0) return exact;
  let partial = 0;
  for (const tok of unit.uniqueTokens) {
    if (tok.includes(queryToken)) {
      partial += (unit.tokenFreq.get(tok) ?? 1) * 0.5;
    }
  }
  return partial;
}

function selectAnchorLine(
  unit: SearchUnit,
  phraseLower: string,
  tokens: readonly string[],
): number {
  let bestLine = unit.start_line;
  let bestLineScore = -1;

  for (let ln = unit.start_line; ln <= unit.end_line; ln++) {
    const raw = unit.lines[ln - 1] ?? '';
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    let score = phraseLower && lower.includes(phraseLower) ? 10 : 0;
    const lineToks = new Set(tokenizeSearchText(lower));
    let matchedDistinct = 0;
    for (const q of tokens) {
      if (lineToks.has(q)) {
        matchedDistinct += 1;
        score += 2;
      } else if (lower.includes(q)) {
        matchedDistinct += 1;
        score += 1;
      }
    }
    if (matchedDistinct > 0) {
      // Slight preference for actual content lines over pure heading underlines/fences.
      score += matchedDistinct * 0.5;
      if (score > bestLineScore) {
        bestLineScore = score;
        bestLine = ln;
      }
    }
  }
  return bestLine;
}

export function searchReferenceCorpus(
  corpus: LoadedReferenceCorpus,
  query: string,
  optsOrMaxMatches: number | SearchReferenceOptions = DEFAULT_MAX_SEARCH_HITS,
): ReferenceSearchHit[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];

  const opts: SearchReferenceOptions =
    typeof optsOrMaxMatches === 'number' ? { maxMatches: optsOrMaxMatches } : optsOrMaxMatches;
  const maxMatches = opts.maxMatches ?? DEFAULT_MAX_SEARCH_HITS;
  const maxPerDoc =
    opts.maxPerDoc ?? (opts.id !== undefined ? maxMatches : DEFAULT_MAX_HITS_PER_DOC);

  const tokensRaw = tokenizeSearchText(trimmed);
  const queryTokens = Array.from(new Set(tokensRaw.length > 0 ? tokensRaw : [trimmed]));
  const useRawSubstring = tokensRaw.length === 0;

  const allUnits = corpus.docs.flatMap((doc) => buildSearchUnits(doc));
  if (allUnits.length === 0) return [];

  const avgdl = allUnits.reduce((sum, u) => sum + u.dl, 0) / allUnits.length || 1;
  const docCount = allUnits.length;

  const dfMap = new Map<string, number>();
  for (const q of queryTokens) {
    let df = 0;
    for (const u of allUnits) {
      const hit = useRawSubstring ? u.fullLower.includes(q) : tokenUnitFrequency(u, q) > 0;
      if (hit) df += 1;
    }
    dfMap.set(q, df);
  }

  const candidateUnits = opts.id ? allUnits.filter((u) => u.doc.id === opts.id) : allUnits;
  const scored: ReferenceSearchHit[] = [];

  for (const u of candidateUnits) {
    let bm25 = 0;
    let matchedCount = 0;
    let titleMatchedCount = 0;

    for (const q of queryTokens) {
      const tf = useRawSubstring ? (u.fullLower.includes(q) ? 1 : 0) : tokenUnitFrequency(u, q);
      if (tf <= 0) continue;
      matchedCount += 1;
      if (u.titleLower.includes(q)) {
        titleMatchedCount += 1;
      }
      const df = dfMap.get(q) ?? 1;
      const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
      const norm = tf + BM25_K1 * (1 - BM25_B + BM25_B * (u.dl / avgdl));
      bm25 += idf * ((tf * (BM25_K1 + 1)) / (norm || 1));
    }

    if (matchedCount === 0) continue;

    const coverage = matchedCount / queryTokens.length;
    const titleRatio = titleMatchedCount / queryTokens.length;
    const exactPhraseInBody = u.fullLower.includes(trimmed);
    const exactPhraseInTitle = u.titleLower.includes(trimmed);

    let score = bm25 * (0.5 + 0.5 * coverage);
    score += titleRatio * 1.5;
    if (exactPhraseInBody) score += 2.5;
    if (exactPhraseInTitle) score += 2.0;

    const anchorLine = selectAnchorLine(u, trimmed, queryTokens);
    const totalLines = u.lines.length;
    const winStart = Math.max(1, anchorLine - 2);
    const winEnd = Math.min(totalLines, anchorLine + 2);
    const anchorClean = (u.lines[anchorLine - 1] ?? '').trim();
    const excerpt = anchorClean.length <= 200 ? anchorClean : `${anchorClean.slice(0, 197)}...`;
    const rawSnippet = u.lines
      .slice(winStart - 1, winEnd)
      .join('\n')
      .trim();
    const snippet =
      rawSnippet.length <= MAX_SNIPPET_CHARS
        ? rawSnippet
        : `${rawSnippet.slice(0, MAX_SNIPPET_CHARS - 3)}...`;

    scored.push({
      id: u.doc.id,
      title: u.doc.title,
      placement: u.doc.placement,
      ...(u.section ? { section: u.section } : {}),
      line: anchorLine,
      start_line: u.start_line,
      end_line: u.end_line,
      score: Number(score.toFixed(4)),
      excerpt,
      snippet,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id) || a.line - b.line);

  const hits: ReferenceSearchHit[] = [];
  const perDocCount = new Map<string, number>();
  for (const hit of scored) {
    const count = perDocCount.get(hit.id) ?? 0;
    if (count >= maxPerDoc) continue;
    perDocCount.set(hit.id, count + 1);
    hits.push(hit);
    if (hits.length >= maxMatches) break;
  }

  return hits;
}
