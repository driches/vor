<script lang="ts">
  import type { LocalWorkspaceStatus, ReviewLogEntry, RunSummary } from './api';
  import DiffViewer from './DiffViewer.svelte';
  import RunDetail from './RunDetail.svelte';

  export interface LocalReviewStoreSlice {
    running: boolean;
    logs: ReviewLogEntry[];
    lastRun: RunSummary | null;
    error: string | null;
    startReview: (target: 'auto' | 'working-tree' | 'range') => Promise<void>;
  }

  let {
    status,
    reviewStore,
  }: {
    status: LocalWorkspaceStatus | null;
    reviewStore: LocalReviewStoreSlice;
  } = $props();

  let target = $state<'auto' | 'working-tree' | 'range'>('auto');
  let tab = $state<'diff' | 'review'>('diff');
  let selectedFilePath = $state('');

  // Keep the review tab visible when returning while a persistent job is active.
  // addressing #5062998791 (Codex review).
  $effect(() => {
    if (reviewStore.running) {
      tab = 'review';
    }
  });

  const totalDiff = $derived(Math.max(1, (status?.additions ?? 0) + (status?.deletions ?? 0)));
  const plusPct = $derived(Math.round(((status?.additions ?? 0) / totalDiff) * 100));
  const minusPct = $derived(100 - plusPct);

  async function runReview() {
    tab = 'review';
    await reviewStore.startReview(target);
  }
</script>

<div class="pr-workspace">
  <div class="pr-hero">
    <div class="pr-hero-main">
      <div class="pr-hero-eyebrow">
        <span class={`status-badge ${status?.dirty ? 'draft' : 'open'}`}>
          {status?.dirty ? 'dirty working tree' : 'clean'}
        </span>
        {#if status}
          <span class="branch-flow">{status.branch}</span>
        {/if}
      </div>
      <h2>Local Workspace</h2>
      {#if status}
        <div class="pr-hero-meta">
          <span>{status.files.length} changed file(s)</span>
          <span class="diffstat">
            <span class="add">+{status.additions.toLocaleString()}</span>
            <span class="del">-{status.deletions.toLocaleString()}</span>
            <span class="diffstat-bar" aria-hidden="true">
              <span class="diffstat-plus" style:width={`${plusPct}%`}></span>
              <span class="diffstat-minus" style:width={`${minusPct}%`}></span>
            </span>
          </span>
        </div>
      {/if}
    </div>

    <div class="pr-hero-actions">
      <div class="segmented" aria-label="Review target">
        <button class:active={target === 'auto'} onclick={() => (target = 'auto')}>Auto</button>
        <button class:active={target === 'working-tree'} onclick={() => (target = 'working-tree')}>
          Worktree
        </button>
        <button class:active={target === 'range'} onclick={() => (target = 'range')}>Range</button>
      </div>
      <button class="btn-primary" onclick={runReview} disabled={reviewStore.running}>
        {reviewStore.running ? 'Reviewing…' : 'Review now'}
      </button>
    </div>
  </div>

  <div class="tabbar">
    <button class:active={tab === 'diff'} onclick={() => (tab = 'diff')}>
      Files & Diff <span class="tab-count">{status?.files.length ?? 0}</span>
    </button>
    <button class:active={tab === 'review'} onclick={() => (tab = 'review')}>
      Vor Review <span class="tab-count">{reviewStore.lastRun?.findings.length ?? 0}</span>
    </button>
  </div>

  {#if reviewStore.error}
    <div class="toast error">{reviewStore.error}</div>
  {/if}

  {#if tab === 'diff'}
    <DiffViewer files={status?.files ?? []} bind:selectedFilePath />
  {:else if reviewStore.running}
    <div class="card">
      <div class="card-head">
        <h3>Running Local Review…</h3>
        <span class="badge coral">live</span>
      </div>
      <pre class="log-console">{reviewStore.logs.map((l) => `[${l.level}] ${l.message}`).join('\n') || 'Waiting for logs…'}</pre>
    </div>
  {:else if reviewStore.lastRun}
    <RunDetail run={reviewStore.lastRun} />
  {:else}
    <div class="empty-hero">
      <h3>Ready for local review</h3>
      <p>Run scanners and the LLM agent against your working tree or branch range.</p>
      <button class="btn-primary" onclick={runReview}>Review now</button>
    </div>
  {/if}
</div>
