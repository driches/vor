/**
 * Text normalization, HTML-to-markdown conversion, heading extraction, and
 * UTF-8 byte capping for reference documents.
 */

import { parse as parseYaml } from 'yaml';

const ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function safeFromCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) {
    return fallback;
  }
  return String.fromCodePoint(code);
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return safeFromCodePoint(code, full);
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return safeFromCodePoint(code, full);
    }
    return ENTITY_MAP[entity.toLowerCase()] ?? full;
  });
}

function findTagEndBracket(str: string, start: number): number {
  let quote = 0;
  for (let i = start; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
      continue;
    }
    if (ch === 34 /* " */ || ch === 39 /* ' */) {
      quote = ch;
      continue;
    }
    if (ch === 62 /* > */) {
      return i;
    }
  }
  return -1;
}

function isTagStartChar(ch: number): boolean {
  return (
    (ch >= 97 && ch <= 122) ||
    (ch >= 65 && ch <= 90) ||
    ch === 47 /* / */ ||
    ch === 33 /* ! */ ||
    ch === 63 /* ? */
  );
}

function stripTags(html: string): string {
  const out: string[] = [];
  let cursor = 0;
  while (cursor < html.length) {
    const idx = html.indexOf('<', cursor);
    if (idx === -1) {
      out.push(html.slice(cursor));
      break;
    }
    const next = idx + 1 < html.length ? html.charCodeAt(idx + 1) : -1;
    if (!isTagStartChar(next)) {
      out.push(html.slice(cursor, idx + 1));
      cursor = idx + 1;
      continue;
    }
    const endBracket = findTagEndBracket(html, idx + 1);
    if (endBracket === -1) {
      // Unterminated trailing tag (for example truncated HTML): drop cleanly rather than leaking raw markup.
      out.push(html.slice(cursor, idx));
      break;
    }
    out.push(html.slice(cursor, idx));
    cursor = endBracket + 1;
  }
  return out.join('');
}

const RAW_TEXT_HTML_TAGS = new Set(['script', 'style', 'noscript']);
const OPAQUE_NESTABLE_HTML_TAGS = new Set(['svg']);
const BLOCK_SEPARATOR_HTML_TAGS = new Set([
  'p',
  'div',
  'br',
  'section',
  'article',
  'header',
  'main',
  'aside',
  'blockquote',
  'ul',
  'ol',
  'hr',
  'dt',
  'dd',
]);

function readTagNameAt(lower: string, nameStart: number): number {
  let pos = nameStart;
  while (pos < lower.length) {
    const ch = lower.charCodeAt(pos);
    const isAlphaNum = (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57);
    // Allow '-' after the first character for custom-element / compound tag names.
    const isHyphen = pos > nameStart && ch === 45;
    if (!isAlphaNum && !isHyphen) break;
    pos += 1;
  }
  return pos;
}

function isTagBoundaryChar(ch: number, allowSlash: boolean): boolean {
  return (
    ch === 62 /* > */ ||
    (allowSlash && ch === 47) /* / */ ||
    ch === 32 /* space */ ||
    ch === 9 /* \t */ ||
    ch === 10 /* \n */ ||
    ch === 12 /* \f */ ||
    ch === 13 /* \r */
  );
}

function replaceHtmlElements(
  html: string,
  tagNames: readonly string[],
  transform: (tagName: string, inner: string) => string,
): string {
  // Lowercase ASCII letters only so multi-code-unit Unicode case mappings
  // (e.g. U+0130 -> "i\u0307") cannot shift indices relative to `html`.
  const lower = html.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  const tagSet = new Set(tagNames);
  const stacks = new Map<string, Array<{ openIdx: number; openClose: number }>>();
  const matches = new Map<
    number,
    { tag: string; openClose: number; closeStart: number; closeEnd: number }
  >();

  let rawOpen: {
    tag: string;
    openIdx: number;
    openClose: number;
    depth: number;
    nestable: boolean;
  } | null = null;
  let scan = 0;

  while (scan < lower.length) {
    const idx = lower.indexOf('<', scan);
    if (idx === -1) break;

    if (rawOpen !== null) {
      if (lower.charCodeAt(idx + 1) === 47 /* / */) {
        const nameEnd = readTagNameAt(lower, idx + 2);
        const closeTag = lower.slice(idx + 2, nameEnd);
        const boundary = nameEnd < lower.length ? lower.charCodeAt(nameEnd) : -1;
        if (closeTag === rawOpen.tag && isTagBoundaryChar(boundary, false)) {
          const endBracket = findTagEndBracket(lower, nameEnd);
          if (endBracket === -1) break;
          rawOpen.depth -= 1;
          if (rawOpen.depth === 0) {
            matches.set(rawOpen.openIdx, {
              tag: rawOpen.tag,
              openClose: rawOpen.openClose,
              closeStart: idx,
              closeEnd: endBracket + 1,
            });
            rawOpen = null;
          }
          scan = endBracket + 1;
          continue;
        }
      } else if (rawOpen.nestable) {
        const nameEnd = readTagNameAt(lower, idx + 1);
        const openTag = lower.slice(idx + 1, nameEnd);
        const boundary = nameEnd < lower.length ? lower.charCodeAt(nameEnd) : -1;
        if (openTag === rawOpen.tag && isTagBoundaryChar(boundary, true)) {
          const endBracket = findTagEndBracket(lower, nameEnd);
          if (endBracket === -1) break;
          if (html.charCodeAt(endBracket - 1) !== 47 /* / */) {
            rawOpen.depth += 1;
          }
          scan = endBracket + 1;
          continue;
        }
      }
      scan = idx + 1;
      continue;
    }

    if (lower.startsWith('<!--', idx)) {
      const endIdx = lower.indexOf('-->', idx + 4);
      const closeEnd = endIdx === -1 ? lower.length : endIdx + 3;
      if (tagSet.has('!--')) {
        matches.set(idx, {
          tag: '!--',
          openClose: idx + 3,
          closeStart: endIdx === -1 ? lower.length : endIdx,
          closeEnd,
        });
      }
      scan = closeEnd;
      continue;
    }

    if (lower.charCodeAt(idx + 1) === 47 /* / */) {
      const nameEnd = readTagNameAt(lower, idx + 2);
      if (nameEnd === idx + 2) {
        scan = idx + 1;
        continue;
      }
      const closeTag = lower.slice(idx + 2, nameEnd);
      const boundary = nameEnd < lower.length ? lower.charCodeAt(nameEnd) : -1;
      if (!tagSet.has(closeTag) || !isTagBoundaryChar(boundary, false)) {
        scan = idx + 1;
        continue;
      }
      const endBracket = findTagEndBracket(lower, nameEnd);
      if (endBracket === -1) break;
      const frame = stacks.get(closeTag)?.pop();
      if (frame) {
        matches.set(frame.openIdx, {
          tag: closeTag,
          openClose: frame.openClose,
          closeStart: idx,
          closeEnd: endBracket + 1,
        });
      }
      scan = endBracket + 1;
      continue;
    }

    const nameEnd = readTagNameAt(lower, idx + 1);
    if (nameEnd === idx + 1) {
      scan = idx + 1;
      continue;
    }
    const openTag = lower.slice(idx + 1, nameEnd);
    const boundary = nameEnd < lower.length ? lower.charCodeAt(nameEnd) : -1;
    if (!tagSet.has(openTag) || !isTagBoundaryChar(boundary, true)) {
      scan = idx + 1;
      continue;
    }
    const openClose = findTagEndBracket(lower, nameEnd);
    if (openClose === -1) {
      if (RAW_TEXT_HTML_TAGS.has(openTag) || OPAQUE_NESTABLE_HTML_TAGS.has(openTag)) {
        matches.set(idx, {
          tag: openTag,
          openClose: lower.length - 1,
          closeStart: lower.length,
          closeEnd: lower.length,
        });
      }
      break;
    }
    if (html.charCodeAt(openClose - 1) === 47 /* / */) {
      scan = openClose + 1;
      continue;
    }
    if (RAW_TEXT_HTML_TAGS.has(openTag) || OPAQUE_NESTABLE_HTML_TAGS.has(openTag)) {
      rawOpen = {
        tag: openTag,
        openIdx: idx,
        openClose,
        depth: 1,
        nestable: OPAQUE_NESTABLE_HTML_TAGS.has(openTag),
      };
      scan = openClose + 1;
      continue;
    }
    let stack = stacks.get(openTag);
    if (!stack) {
      stack = [];
      stacks.set(openTag, stack);
    }
    stack.push({ openIdx: idx, openClose });
    scan = openClose + 1;
  }

  if (rawOpen !== null) {
    matches.set(rawOpen.openIdx, {
      tag: rawOpen.tag,
      openClose: rawOpen.openClose,
      closeStart: lower.length,
      closeEnd: lower.length,
    });
  }

  const out: string[] = [];
  let cursor = 0;
  while (cursor < lower.length) {
    const openIdx = lower.indexOf('<', cursor);
    if (openIdx === -1) {
      out.push(html.slice(cursor));
      break;
    }
    const m = matches.get(openIdx);
    if (m) {
      out.push(html.slice(cursor, openIdx));
      out.push(transform(m.tag, html.slice(m.openClose + 1, m.closeStart)));
      cursor = m.closeEnd;
      continue;
    }
    out.push(html.slice(cursor, openIdx + 1));
    cursor = openIdx + 1;
  }

  return out.join('');
}

function collapseInlineBlockText(html: string): string {
  return stripTags(replaceBlockSeparatorTags(html)).replace(/\s+/g, ' ').trim();
}

function extractImplicitTableCells(rowInner: string): string[] {
  const lower = rowInner.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  const cellSpans: Array<{ contentStart: number; tagStart: number }> = [];
  let cursor = 0;
  while (cursor < lower.length) {
    const idx = lower.indexOf('<', cursor);
    if (idx === -1) break;
    const nameEnd = readTagNameAt(lower, idx + 1);
    const tag = lower.slice(idx + 1, nameEnd);
    const boundary = nameEnd < lower.length ? lower.charCodeAt(nameEnd) : -1;
    if ((tag === 'td' || tag === 'th') && isTagBoundaryChar(boundary, true)) {
      const endBracket = findTagEndBracket(lower, nameEnd);
      if (endBracket === -1) break;
      cellSpans.push({ tagStart: idx, contentStart: endBracket + 1 });
      cursor = endBracket + 1;
      continue;
    }
    cursor = idx + 1;
  }
  const cells: string[] = [];
  for (let i = 0; i < cellSpans.length; i += 1) {
    const start = cellSpans[i]!.contentStart;
    const end = i + 1 < cellSpans.length ? cellSpans[i + 1]!.tagStart : rowInner.length;
    cells.push(collapseInlineBlockText(rowInner.slice(start, end)));
  }
  return cells;
}

function replaceBlockSeparatorTags(html: string): string {
  const lower = html.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  const out: string[] = [];
  let cursor = 0;
  while (cursor < lower.length) {
    const idx = lower.indexOf('<', cursor);
    if (idx === -1) {
      out.push(html.slice(cursor));
      break;
    }
    const isClose = lower.charCodeAt(idx + 1) === 47; /* / */
    const nameStart = isClose ? idx + 2 : idx + 1;
    const nameEnd = readTagNameAt(lower, nameStart);
    const tag = lower.slice(nameStart, nameEnd);
    const boundary = nameEnd < lower.length ? lower.charCodeAt(nameEnd) : -1;
    if (
      nameEnd > nameStart &&
      BLOCK_SEPARATOR_HTML_TAGS.has(tag) &&
      isTagBoundaryChar(boundary, !isClose)
    ) {
      const endBracket = findTagEndBracket(lower, nameEnd);
      if (endBracket !== -1) {
        out.push(html.slice(cursor, idx), '\n');
        cursor = endBracket + 1;
        continue;
      }
    }
    out.push(html.slice(cursor, idx + 1));
    cursor = idx + 1;
  }
  return out.join('');
}

function htmlToMarkdownText(html: string): string {
  // Strip HTML comments alongside raw-text/chrome blocks in a single scan so
  // `<!--` inside raw-text elements (e.g. JS string literals in <script>) isn't
  // treated as an unclosed comment, while commented-out `<script>` stays inert.
  let out = replaceHtmlElements(
    html,
    ['!--', 'script', 'style', 'noscript', 'head', 'template', 'svg', 'nav', 'footer'],
    () => '',
  );

  // Protect <pre> blocks before <li> / <table> whitespace collapsing so nested
  // multiline code blocks keep their newlines and indentation intact.
  let tokenSeed = 0;
  let tokenPrefix = `VORPRE${tokenSeed}TOKEN`;
  while (out.includes(tokenPrefix)) {
    tokenSeed += 1;
    tokenPrefix = `VORPRE${tokenSeed}TOKEN`;
  }
  const preBlocks: string[] = [];
  out = replaceHtmlElements(out, ['pre'], (_tag, inner) => {
    const clean = decodeHtmlEntities(stripTags(inner)).trim();
    const token = `${tokenPrefix}${preBlocks.length}END`;
    preBlocks.push(`\n\`\`\`\n${clean}\n\`\`\`\n`);
    return ` ${token} `;
  });

  // Inline code spans.
  out = replaceHtmlElements(out, ['code'], (_tag, inner) => {
    const clean = stripTags(inner).trim();
    return clean ? `\`${clean}\`` : '';
  });

  // Headings h1..h6 -> Markdown #..######.
  out = replaceHtmlElements(out, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'], (tag, inner) => {
    const hashes = '#'.repeat(Number(tag.slice(1)));
    const clean = stripTags(inner).replace(/\s+/g, ' ').trim();
    return clean ? `\n${hashes} ${clean}\n` : '\n';
  });

  // Tables: convert <tr> rows (and cells <th>/<td>) into Markdown pipe rows.
  out = replaceHtmlElements(out, ['tr'], (_tag, inner) => {
    const cells: string[] = [];
    replaceHtmlElements(inner, ['th', 'td'], (_cellTag, cellInner) => {
      cells.push(collapseInlineBlockText(cellInner));
      return '';
    });
    if (cells.length === 0) {
      const implicitCells = extractImplicitTableCells(inner);
      if (implicitCells.length > 0) {
        return `\n| ${implicitCells.join(' | ')} |\n`;
      }
      const fallback = collapseInlineBlockText(inner);
      return fallback ? `\n${fallback}\n` : '';
    }
    return `\n| ${cells.join(' | ')} |\n`;
  });
  out = replaceHtmlElements(out, ['th', 'td'], (_tag, inner) => {
    const clean = collapseInlineBlockText(inner);
    return clean ? ` ${clean} |` : ' |';
  });

  // List items.
  out = replaceHtmlElements(out, ['li'], (_tag, inner) => {
    const clean = collapseInlineBlockText(inner);
    return clean ? `\n- ${clean}` : '';
  });

  // Block separators -> newlines (quote-aware for attributes containing `>`).
  out = replaceBlockSeparatorTags(out);

  // Drop remaining markup and decode entities, then restore preserved <pre> blocks in a single pass.
  out = decodeHtmlEntities(stripTags(out));
  if (preBlocks.length > 0) {
    const tokenRe = new RegExp(`${tokenPrefix}(\\d+)END`, 'g');
    out = out.replace(tokenRe, (match, idxStr: string) => preBlocks[Number(idxStr)] ?? match);
  }
  return out;
}

export function isLikelyBinary(input: Buffer | string): boolean {
  if (Buffer.isBuffer(input)) {
    return input.subarray(0, 8192).includes(0);
  }
  return input.slice(0, 8192).includes('\0');
}

export function normalizeDocumentText(raw: string, contentType?: string): string {
  const lf = raw.replace(/\r\n?/g, '\n');
  const isHtml =
    (contentType !== undefined && contentType.toLowerCase().includes('html')) ||
    /^\s*(?:<!doctype\s+html|<html\b)/i.test(lf);

  const text = isHtml ? htmlToMarkdownText(lf) : lf;
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface DocumentSection {
  level: number;
  title: string;
  start_line: number;
  end_line: number;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractAppliesToValue(raw: unknown): string[] | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? [trimmed] : undefined;
  }
  if (Array.isArray(raw)) {
    const items = raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

export function parseYamlFrontmatter(text: string): {
  title?: string;
  applies_to?: string[];
  body: string;
  bodyStartLine: number;
} {
  const lf = text.replace(/\r\n?/g, '\n');
  const m = lf.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!m) return { body: lf, bodyStartLine: 1 };
  const yaml = m[1]!;
  const body = lf.slice(m[0].length);
  const bodyStartLine = 1 + (lf.slice(0, m[0].length).match(/\n/g)?.length ?? 0);

  let title: string | undefined;
  let appliesTo: string[] | undefined;
  try {
    const parsed: unknown = parseYaml(yaml);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.title === 'string' && rec.title.trim()) {
        title = rec.title.trim();
      }
      appliesTo = extractAppliesToValue(rec.applies_to);
    }
  } catch {
    // Malformed YAML frontmatter (e.g. unquoted colons in a title) falls back
    // to simple line-based title extraction so docs still ingest cleanly.
    const titleMatch = yaml.match(/^\s*title\s*:\s*(.+?)\s*$/m);
    if (titleMatch?.[1]) title = unquoteYamlScalar(titleMatch[1]);
  }

  return {
    ...(title ? { title } : {}),
    ...(appliesTo ? { applies_to: appliesTo } : {}),
    body,
    bodyStartLine,
  };
}

function finalizeSectionRanges(
  starts: Array<{ level: number; title: string; start_line: number }>,
  totalLines: number,
): DocumentSection[] {
  return starts.map((s, i) => {
    let endLine = totalLines;
    for (let j = i + 1; j < starts.length; j += 1) {
      if (starts[j]!.level <= s.level) {
        endLine = Math.max(s.start_line, starts[j]!.start_line - 1);
        break;
      }
    }
    return { level: s.level, title: s.title, start_line: s.start_line, end_line: endLine };
  });
}

function extractJsonSections(lines: readonly string[], startIdx: number): DocumentSection[] {
  const starts: Array<{ level: number; title: string; start_line: number }> = [];
  let depth = 0;
  let inPathsBlock = false;
  let inString = false;
  let escapeNext = false;

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const depthAtLineStart = depth;
    if (depthAtLineStart === 1) {
      const topMatch = trimmed.match(/^"([^"]+)"\s*:/);
      if (topMatch?.[1]) {
        const key = topMatch[1];
        starts.push({ level: 1, title: key, start_line: i + 1 });
        inPathsBlock = key === 'paths';
      }
    } else if (depthAtLineStart === 2 && inPathsBlock) {
      const pathMatch = trimmed.match(/^"([^"]+)"\s*:/);
      if (pathMatch?.[1]) {
        starts.push({ level: 2, title: pathMatch[1], start_line: i + 1 });
      }
    }

    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c]!;
      if (inString) {
        if (escapeNext) {
          escapeNext = false;
        } else if (ch === '\\') {
          escapeNext = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth = Math.max(0, depth - 1);
        if (depth <= 1) inPathsBlock = false;
      }
    }
  }
  return finalizeSectionRanges(starts, lines.length);
}

function extractYamlOpenApiSections(lines: readonly string[], startIdx: number): DocumentSection[] {
  const starts: Array<{ level: number; title: string; start_line: number }> = [];
  let currentTop = '';
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const topMatch = line.match(/^(['"]?[A-Za-z0-9_.-]+['"]?)\s*:/);
    if (topMatch?.[1]) {
      currentTop = unquoteYamlScalar(topMatch[1]);
      starts.push({ level: 1, title: currentTop, start_line: i + 1 });
      continue;
    }
    if (currentTop === 'paths') {
      const routeMatch = line.match(/^\s{1,6}(['"]?\/[^'"\s:]+['"]?)\s*:/);
      if (routeMatch?.[1]) {
        starts.push({
          level: 2,
          title: unquoteYamlScalar(routeMatch[1]),
          start_line: i + 1,
        });
      }
    }
  }
  return finalizeSectionRanges(starts, lines.length);
}

/**
 * Extract structured section outlines (`H1-H4` for Markdown; top-level and
 * OpenAPI `paths` keys for JSON/YAML docs) with exact 1-based line ranges.
 */
export function extractDocumentSections(content: string, sourceHint?: string): DocumentSection[] {
  const lf = content.replace(/\r\n?/g, '\n');
  const lines = lf.split('\n');
  const lowerHint = sourceHint?.toLowerCase() ?? '';
  const isYamlExt = lowerHint.endsWith('.yaml') || lowerHint.endsWith('.yml');
  const isMarkdownOrTextExt = /\.(?:md|mdx|markdown|txt)$/i.test(lowerHint);
  const { body, bodyStartLine } = isYamlExt
    ? { body: lf, bodyStartLine: 1 }
    : parseYamlFrontmatter(lf);
  const startIdx = Math.max(0, bodyStartLine - 1);
  const bodyTrimmed = body.trimStart();

  if (lowerHint.endsWith('.json') || (bodyTrimmed.startsWith('{') && !isMarkdownOrTextExt)) {
    return extractJsonSections(lines, startIdx);
  }
  if (isYamlExt) return extractYamlOpenApiSections(lines, startIdx);
  if (!isMarkdownOrTextExt) {
    // Inspect each leading comment or blank line once, even for documents
    // with no OpenAPI header.
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i]!.trimStart();
      if (!line || line.startsWith('#')) continue;
      if (/^(?:openapi|swagger|asyncapi)\s*:/i.test(line)) {
        return extractYamlOpenApiSections(lines, startIdx);
      }
      break;
    }
  }

  const starts: Array<{ level: number; title: string; start_line: number }> = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (let i = startIdx; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (fenceChar !== null) {
      const closeRe = fenceChar === '`' ? /^(`{3,})$/ : /^(~{3,})$/;
      const closeMatch = closeRe.exec(trimmed);
      if (closeMatch && closeMatch[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = openMatch[2]!;
      if (!(marker[0] === '`' && info.includes('`'))) {
        fenceChar = marker[0] === '~' ? '~' : '`';
        fenceLen = marker.length;
        continue;
      }
    }
    const m = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (m?.[1] && m[2]) {
      starts.push({
        level: m[1].length,
        title: m[2].trim(),
        start_line: i + 1,
      });
    }
  }
  return finalizeSectionRanges(starts, lines.length);
}

export function extractDocumentHeadings(markdown: string, maxHeadings = 8): string[] {
  const { body } = parseYamlFrontmatter(markdown);
  const headings: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (fenceChar !== null) {
      const closeRe = fenceChar === '`' ? /^(`{3,})$/ : /^(~{3,})$/;
      const closeMatch = closeRe.exec(trimmed);
      if (closeMatch && closeMatch[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = openMatch[2]!;
      // Per CommonMark, backtick fence info strings cannot contain backticks.
      if (!(marker[0] === '`' && info.includes('`'))) {
        fenceChar = marker[0] === '~' ? '~' : '`';
        fenceLen = marker.length;
        continue;
      }
    }

    const m = trimmed.match(/^#{1,3}\s+(.+?)\s*#*$/);
    if (m?.[1]) {
      headings.push(m[1].trim());
      if (headings.length >= maxHeadings) break;
    }
  }
  return headings;
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): { content: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { content: '', truncated: text.length > 0 };
  }
  const totalBytes = Buffer.byteLength(text, 'utf-8');
  if (totalBytes <= maxBytes) {
    return { content: text, truncated: false };
  }

  const notice = `\n\n...(truncated at ${maxBytes} bytes)`;
  const noticeBytes = Buffer.byteLength(notice, 'utf-8');
  if (noticeBytes >= maxBytes) {
    // Budget cannot even accommodate the truncation notice; return empty so
    // callers' `maxBytes` ceiling is never exceeded.
    return { content: '', truncated: true };
  }
  const budget = maxBytes - noticeBytes;
  const rawBuf = Buffer.from(text, 'utf-8');
  // Avoid cutting inside a multi-byte UTF-8 character (continuation bytes 10xxxxxx).
  let end = Math.min(budget, rawBuf.length);
  while (end > 0 && (rawBuf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  if (end === 0) {
    return { content: '', truncated: true };
  }
  let sliced = rawBuf.subarray(0, end).toString('utf-8');
  const lastNewline = sliced.lastIndexOf('\n');
  // Snap to a line boundary when one sits in the final 20% of the budget to
  // avoid mid-line cuts without discarding large chunks of single-line text.
  if (lastNewline > sliced.length * 0.8) {
    sliced = sliced.slice(0, lastNewline);
  }
  return { content: `${sliced.trimEnd()}${notice}`, truncated: true };
}
