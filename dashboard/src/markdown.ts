/**
 * Safe zero-dependency Markdown renderer and relative-time formatter for the
 * local web dashboard. All raw text is HTML-escaped before any Markdown tokens
 * are transformed so untrusted PR descriptions/comments can never inject HTML.
 */

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function formatInline(escaped: string): string {
  const codeSpans: string[] = [];
  let s = escaped.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeSpans.push(`<code>${code}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });

  // Safe links [label](https://...)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const decodedUrl = url.replace(/&amp;/g, '&');
    const href = safeHref(decodedUrl);
    if (!href) return label;
    return `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${label}</a>`;
  });

  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

  return s.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeSpans[Number(idx)] ?? '');
}

const FENCE_OPEN_RE = /^(`{3,})([\w-]*)\s*$/;

export function renderMarkdown(source: string): string {
  if (!source || !source.trim()) return '<p class="md-empty">(no description)</p>';

  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code blocks (3+ backticks, e.g. ``` or ```` wrapping nested ```).
    // addressing #5062179363 (Codex review).
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const fenceLen = fenceMatch[1]!.length;
      const closeRe = new RegExp(`^\`{${fenceLen},}\\s*$`);
      const lang = (fenceMatch[2] ?? '').toLowerCase();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        body.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence
      const escapedCode = escapeHtml(body.join('\n'));
      if (lang === 'suggestion') {
        out.push(
          `<div class="md-suggestion"><div class="md-suggestion-hd">Suggested change</div><pre><code>${escapedCode}</code></pre></div>`,
        );
      } else {
        out.push(
          `<pre class="md-pre">${lang ? `<span class="md-lang">${escapeHtml(lang)}</span>` : ''}<code>${escapedCode}</code></pre>`,
        );
      }
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(line.trim())) {
      out.push('<hr />');
      i += 1;
      continue;
    }

    // Headings (# .. ####)
    const headingMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      out.push(`<h${level}>${formatInline(escapeHtml(headingMatch[2]!))}</h${level}>`);
      i += 1;
      continue;
    }

    // Blockquote
    if (line.trimStart().startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trimStart().startsWith('>')) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${formatInline(escapeHtml(quoteLines.join(' ')))}</blockquote>`);
      continue;
    }

    // Unordered list / GitHub checklist
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        const raw = lines[i]!.replace(/^\s*[-*]\s+/, '');
        const checkMatch = raw.match(/^\[([ xX])\]\s+(.*)$/);
        if (checkMatch) {
          const checked = checkMatch[1]!.toLowerCase() === 'x';
          items.push(
            `<li class="md-check ${checked ? 'is-checked' : ''}"><span class="md-check-box">${checked ? '✓' : ''}</span><span>${formatInline(escapeHtml(checkMatch[2]!))}</span></li>`,
          );
        } else {
          items.push(`<li>${formatInline(escapeHtml(raw))}</li>`);
        }
        i += 1;
      }
      out.push(`<ul class="md-list">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        const raw = lines[i]!.replace(/^\s*\d+\.\s+/, '');
        items.push(`<li>${formatInline(escapeHtml(raw))}</li>`);
        i += 1;
      }
      out.push(`<ol class="md-list">${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (join contiguous plain lines)
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !FENCE_OPEN_RE.test(lines[i]!) &&
      !/^#{1,4}\s+/.test(lines[i]!) &&
      !/^\s*[-*]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !/^\s*>/.test(lines[i]!)
    ) {
      para.push(lines[i]!);
      i += 1;
    }
    // Defensive progress guard so unrecognized fence-like lines can never spin.
    // addressing #5062179363 (Codex review).
    if (para.length === 0) {
      para.push(lines[i]!);
      i += 1;
    }
    out.push(`<p>${formatInline(escapeHtml(para.join('\n'))).replace(/\n/g, '<br />')}</p>`);
  }

  return out.join('\n');
}

export function formatRelativeTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
