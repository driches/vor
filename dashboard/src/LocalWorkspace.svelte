<script lang="ts">
  import {
    getJob,
    startLocalReviewAsync,
    type LocalWorkspaceStatus,
    type ReviewLogEntry,
    type RunSummary,
  } from './api';
  import DiffViewer from './DiffViewer.svelte';
  import RunDetail from './RunDetail.svelte';

  let {
    status,
    onRunSaved,
  }: {
    status: LocalWorkspaceStatus | null;
    onRunSaved: (run: RunSummary) => void;
  } = $props();

  let target = $state<'auto' | 'working-tree' | 'range'>('auto');
  let reviewing = $state(false);
  let logs = $state<ReviewLogEntry[]>([]);
  let lastRun = $state<RunSummary | null>(null);
  let error = $state<string | null>(null);
  let tab = $state<'diff' | 'review'>('diff');
  let selectedFilePath = $state('');
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  $effect(() => {
    return () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };
  });

  const totalDiff = $derived(Math.max(1, (status?.additions ?? 0) + (status?.deletions ?? 0)));
  const plusPct = $derived(Math.round(((status?.additions ?? 0) / totalDiff) * 100));
  const minusPct = $derived(100 - plusPct);

  async function runReview() {
    reviewing = true;
    error = null;
    logs = [];
    tab = 'review';
    try {
      const { jobId } = await startLocalReviewAsync({ target });
      pollTimer = setInterval(async () => {
        try {
          const job = await getJob(jobId);
          logs = job.logs;
          if (job.status === 'done') {
            if (pollTimer) clearInterval(pollTimer);
            pollTimer = null;
            reviewing = false;
            const summary = job.result as RunSummary;
            lastRun = summary;
            onRunSaved(summary);
          } else if (job.status === 'error') {
            if (pollTimer) clearInterval(pollTimer);
            pollTimer = null;
            reviewing = false;
            error = job.error ?? 'Local review failed.';
          }
        } catch (err) {
          if (pollTimer) clearInterval(pollTimer);
          pollTimer = null;
          reviewing = false;
          error = (err as Error).message;
        }
      }, 600);
    } catch (err) {
      reviewing = false;
      error = (err as Error).message;
    }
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
              <span class="diffstat-plus" style={`width:${plusPct}%`}></span>
              <span class="diffstat-minus" style={`width:${minusPct}%`}></span>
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
      <button class="btn-primary" onclick={runReview} disabled={reviewing}>
        {reviewing ? 'Reviewing…' : 'Review now'}
      </button>
    </div>
  </div>

  <div class="tabbar">
    <button class:active={tab === 'diff'} onclick={() => (tab = 'diff')}>
      Files & Diff <span class="tab-count">{status?.files.length ?? 0}</span>
    </button>
    <button class:active={tab === 'review'} onclick={() => (tab = 'review')}>
      Vor Review <span class="tab-count">{lastRun?.findings.length ?? 0}</span>
    </button>
  </div>

  {#if error}
    <div class="toast error">{error}</div>
  {/if}

  {#if tab === 'diff'}
    <DiffViewer files={status?.files ?? []} bind:selectedFilePath />
  {:else if reviewing}
    <div class="card">
      <div class="card-head">
        <h3>Running Local Review…</h3>
        <span class="badge coral">live</span>
      </div>
      <pre class="log-console">{logs.map((l) => `[${l.level}] ${l.message}`).join('\n') || 'Waiting for logs…'}</pre>
    </div>
  {:else if lastRun}
    <RunDetail run={lastRun} />
  {:else}
    <div class="empty-hero">
      <h3>Ready for local review</h3>
      <p>Run scanners and the LLM agent against your working tree or branch range.</p>
      <button class="btn-primary" onclick={runReview}>Review now</button>
    </div>
  {/if}
</div>
