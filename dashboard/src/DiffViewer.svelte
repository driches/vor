<script lang="ts">
  import type { PostedFinding, PrFileDiff, PrReviewThread } from './api';
  import { renderMarkdown } from './markdown';

  interface DiffLine {
    kind: 'header' | 'hunk' | 'add' | 'del' | 'context';
    oldLine: number | null;
    newLine: number | null;
    text: string;
  }

  let {
    files,
    selectedFilePath = $bindable(''),
    findings = [],
    threads = [],
  }: {
    files: PrFileDiff[];
    selectedFilePath?: string;
    findings?: PostedFinding[];
    threads?: PrReviewThread[];
  } = $props();

  let fileFilter = $state('');
  let copied = $state(false);

  const filteredFiles = $derived(
    fileFilter.trim()
      ? files.filter((f) => f.path.toLowerCase().includes(fileFilter.trim().toLowerCase()))
      : files,
  );

  const activeFile = $derived(
    files.find((f) => f.path === selectedFilePath) ?? filteredFiles[0] ?? files[0] ?? null,
  );
  const activeIdx = $derived(activeFile ? files.findIndex((f) => f.path === activeFile.path) : -1);

  function splitPath(path: string): { dir: string; base: string } {
    const slash = path.lastIndexOf('/');
    if (slash < 0) return { dir: '', base: path };
    return { dir: path.slice(0, slash + 1), base: path.slice(slash + 1) };
  }

  function statusLetter(status: PrFileDiff['status']): string {
    if (status === 'added') return 'A';
    if (status === 'removed') return 'D';
    if (status === 'renamed') return 'R';
    return 'M';
  }

  function hasMarker(path: string): boolean {
    return (
      findings.some((f) => f.file_path === path) ||
      threads.some((t) => t.path === path && !t.outdated && t.line !== null)
    );
  }

  function parsePatch(patch: string): DiffLine[] {
    if (!patch) return [];
    const out: DiffLine[] = [];
    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;
    for (const line of patch.split('\n')) {
      const m = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      if (m) {
        oldLine = Number.parseInt(m[1], 10);
        newLine = Number.parseInt(m[2], 10);
        inHunk = true;
        out.push({ kind: 'hunk', oldLine: null, newLine: null, text: line });
        continue;
      }
      if (!inHunk || line.startsWith('\\')) {
        out.push({ kind: 'header', oldLine: null, newLine: null, text: line });
        continue;
      }
      if (line.startsWith('+')) {
        out.push({ kind: 'add', oldLine: null, newLine, text: line.slice(1) });
        newLine += 1;
      } else if (line.startsWith('-')) {
        out.push({ kind: 'del', oldLine, newLine: null, text: line.slice(1) });
        oldLine += 1;
      } else {
        out.push({
          kind: 'context',
          oldLine,
          newLine,
          text: line.startsWith(' ') ? line.slice(1) : line,
        });
        oldLine += 1;
        newLine += 1;
      }
    }
    return out;
  }

  function copyPath() {
    if (!activeFile) return;
    navigator.clipboard?.writeText(activeFile.path).catch(() => {
      /* clipboard API unavailable */
    });
    copied = true;
    setTimeout(() => (copied = false), 1400);
  }

  function stepFile(delta: number) {
    if (files.length === 0 || activeIdx < 0) return;
    const next = Math.min(files.length - 1, Math.max(0, activeIdx + delta));
    selectedFilePath = files[next].path;
  }

  const diffLines = $derived(activeFile ? parsePatch(activeFile.patch) : []);
  const findingsForFile = $derived(
    activeFile ? findings.filter((f) => f.file_path === activeFile.path) : [],
  );
  const threadsForFile = $derived(
    activeFile
      ? threads.filter((t) => t.path === activeFile.path && !t.outdated && t.line !== null)
      : [],
  );
</script>

{#if files.length === 0}
  <div class="empty-hero">
    <h3>No changed files</h3>
    <p>There are no textual diffs to display for this view.</p>
  </div>
{:else}
  <div class="diff-layout">
    <div class="file-rail">
      <div class="file-rail-top">
        <div class="search-wrap">
          <svg
            viewBox="0 0 16 16"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            aria-hidden="true"
          >
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5 14 14" stroke-linecap="round" />
          </svg>
          <input
            class="search-input"
            type="text"
            bind:value={fileFilter}
            placeholder={`Filter ${files.length} files…`}
          />
        </div>
      </div>

      <div class="file-rail-list">
        {#each filteredFiles as f (f.path)}
          {@const parts = splitPath(f.path)}
          <button
            class="file-tab"
            class:active={activeFile?.path === f.path}
            onclick={() => (selectedFilePath = f.path)}
            title={f.path}
          >
            <span class="file-tab-left">
              <span class={`file-status ${f.status}`}>{statusLetter(f.status)}</span>
              <span class="file-name-wrap">
                <span class="file-dir">{parts.dir}</span><span class="file-base">{parts.base}</span>
              </span>
            </span>
            <span class="file-stats">
              {#if hasMarker(f.path)}
                <span class="marker-dot" title="Has inline findings or threads"></span>
              {/if}
              {#if f.additions > 0}<span class="add">+{f.additions}</span>{/if}
              {#if f.deletions > 0}<span class="del">-{f.deletions}</span>{/if}
            </span>
          </button>
        {/each}
      </div>
    </div>

    {#if activeFile}
      <div class="diff-pane">
        <div class="diff-header">
          <div class="diff-header-left">
            <span class={`file-status ${activeFile.status}`}>{statusLetter(activeFile.status)}</span>
            <span class="loc" style="color:var(--text);">{activeFile.path}</span>
            <button class="btn-pill" onclick={copyPath}>{copied ? 'Copied' : 'Copy'}</button>
          </div>
          <div class="diff-header-right">
            <span class="diffstat">
              <span class="add">+{activeFile.additions}</span>
              <span class="del">-{activeFile.deletions}</span>
            </span>
            <button class="btn-pill" onclick={() => stepFile(-1)} disabled={activeIdx <= 0}>
              ← Prev
            </button>
            <span class="dim" style="font-family:var(--font-mono);font-size:0.72rem;">
              {activeIdx + 1}/{files.length}
            </span>
            <button
              class="btn-pill"
              onclick={() => stepFile(1)}
              disabled={activeIdx >= files.length - 1}
            >
              Next →
            </button>
          </div>
        </div>

        {#if activeFile.isBinary}
          <p class="dim" style="padding:1.25rem;">Binary file — patch omitted.</p>
        {:else if diffLines.length === 0}
          <p class="dim" style="padding:1.25rem;">No textual diff available for this file.</p>
        {:else}
          <div class="diff-table">
            {#each diffLines as l, i (i)}
              <div class={`diff-row ${l.kind}`}>
                <span class="ln">{l.oldLine ?? ''}</span>
                <span class="ln">{l.newLine ?? ''}</span>
                <span class="sig">{l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}</span>
                <span class="code">{l.text}</span>
              </div>
              {#each findingsForFile.filter((f) => (f.side === 'LEFT' ? l.oldLine === f.line : l.newLine === f.line)) as f (f.side + ':' + f.title + ':' + f.line)}
                <div class={`inline-marker sev-${f.severity}`}>
                  <div class="comment-head">
                    <span class={`sev-tag ${f.severity}`}>{f.severity} · {f.category}</span>
                    <strong>{f.title}</strong>
                    <span class="badge vor">VOR</span>
                  </div>
                  <p style="margin:0.2rem 0 0;color:var(--text-secondary);">{f.why_it_matters}</p>
                  {#if f.suggestion}
                    <pre class="suggestion" style="margin-top:0.45rem;">{f.suggestion}</pre>
                  {/if}
                </div>
              {/each}
              {#each threadsForFile.filter((t) => t.line !== null && (t.side === 'LEFT' ? l.oldLine === t.line : l.newLine === t.line)) as t (t.id)}
                <div class="inline-marker">
                  <div class="comment-head">
                    <span class={`avatar ${t.isVorFinding ? 'vor' : ''}`}>
                      {(t.comments[0]?.author ?? '?').slice(0, 1)}
                    </span>
                    <strong>@{t.comments[0]?.author}</strong>
                    {#if t.isVorFinding}<span class="badge vor">VOR</span>{/if}
                    {#if t.outdated}<span class="badge">outdated</span>{/if}
                  </div>
                  <div class="md-prose">
                    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                    {@html renderMarkdown(t.comments[0]?.body ?? '')}
                  </div>
                </div>
              {/each}
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/if}
