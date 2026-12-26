<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import {
    getContext,
    getJob,
    getPrDetail,
    getRun,
    listPrs,
    listRuns,
    startPrReview,
    type DashboardContext,
    type PostedFinding,
    type PrDetail,
    type PrListItem,
    type PrReviewResult,
    type ReviewLogEntry,
    type RunSummary,
  } from './api';
  import { formatRelativeTime } from './markdown';
  import LocalWorkspace from './LocalWorkspace.svelte';
  import PrWorkspace from './PrWorkspace.svelte';
  import RunDetail from './RunDetail.svelte';
  import VorLogo from './VorLogo.svelte';

  let mode = $state<'prs' | 'local' | 'runs'>('prs');
  let ctx = $state<DashboardContext | null>(null);
  let error = $state<string | null>(null);

  // Runs state
  let runs = $state<RunSummary[]>([]);
  let selectedRun = $state<RunSummary | null>(null);
  let loadingRuns = $state(true);

  // PRs state
  let prState = $state<'open' | 'closed' | 'all'>('open');
  let prSearch = $state('');
  let searchInputEl = $state<HTMLInputElement | null>(null);
  let prs = $state<PrListItem[]>([]);
  let prsConfigured = $state(false);
  let loadingPrs = $state(true);
  let selectedPr = $state<PrDetail | null>(null);
  let loadingPrDetail = $state(false);
  let prLoadSeq = 0;

  // Lift PR review state and job polling into App so navigating between PRs or
  // modes never discards completed findings, triage selections, or active jobs.
  // addressing #5062179367 (Codex review).
  let reviewResultsByPr = $state<Record<number, PrReviewResult>>({});
  let selectedMapsByPr = $state<Record<number, Record<string, boolean>>>({});
  let activeJobsByPr = $state<
    Record<number, { jobId: string; running: boolean; logs: ReviewLogEntry[]; error?: string }>
  >({});
  const prPollTimers = new Map<number, ReturnType<typeof setInterval>>();

  function findingKey(f: PostedFinding, idx: number): string {
    return `${idx}:${f.file_path}:${f.line}:${f.title}`;
  }

  function stopPrPoll(pullNumber: number) {
    const timer = prPollTimers.get(pullNumber);
    if (timer) {
      clearInterval(timer);
      prPollTimers.delete(pullNumber);
    }
  }

  async function runPrReviewPersistent(pullNumber: number) {
    if (activeJobsByPr[pullNumber]?.running) return;
    stopPrPoll(pullNumber);
    activeJobsByPr = {
      ...activeJobsByPr,
      [pullNumber]: { jobId: '', running: true, logs: [] },
    };
    try {
      const { jobId } = await startPrReview(pullNumber);
      activeJobsByPr = {
        ...activeJobsByPr,
        [pullNumber]: { jobId, running: true, logs: [] },
      };
      const timer = setInterval(async () => {
        try {
          const job = await getJob(jobId);
          if (job.status === 'done') {
            stopPrPoll(pullNumber);
            const res = job.result as PrReviewResult;
            reviewResultsByPr = { ...reviewResultsByPr, [pullNumber]: res };
            const nextMap: Record<string, boolean> = {};
            res.findings.forEach((f, i) => {
              nextMap[findingKey(f, i)] = true;
            });
            selectedMapsByPr = { ...selectedMapsByPr, [pullNumber]: nextMap };
            activeJobsByPr = {
              ...activeJobsByPr,
              [pullNumber]: { jobId, running: false, logs: job.logs },
            };
            if (selectedPr?.number === pullNumber && res.headSha !== selectedPr.headSha) {
              // Refresh PR detail when HEAD moved before review ran.
              // addressing #5062179370 (Codex review).
              await openPr(pullNumber);
            }
          } else if (job.status === 'error') {
            stopPrPoll(pullNumber);
            activeJobsByPr = {
              ...activeJobsByPr,
              [pullNumber]: {
                jobId,
                running: false,
                logs: job.logs,
                error: job.error ?? 'Review failed.',
              },
            };
          } else {
            activeJobsByPr = {
              ...activeJobsByPr,
              [pullNumber]: { jobId, running: true, logs: job.logs },
            };
          }
        } catch (err) {
          stopPrPoll(pullNumber);
          activeJobsByPr = {
            ...activeJobsByPr,
            [pullNumber]: {
              jobId,
              running: false,
              logs: activeJobsByPr[pullNumber]?.logs ?? [],
              error: (err as Error).message,
            },
          };
        }
      }, 600);
      prPollTimers.set(pullNumber, timer);
    } catch (err) {
      activeJobsByPr = {
        ...activeJobsByPr,
        [pullNumber]: { jobId: '', running: false, logs: [], error: (err as Error).message },
      };
    }
  }

  function togglePrFinding(pullNumber: number, key: string) {
    const current = selectedMapsByPr[pullNumber] ?? {};
    selectedMapsByPr = {
      ...selectedMapsByPr,
      [pullNumber]: { ...current, [key]: !(current[key] ?? true) },
    };
  }

  function setAllPrFindings(pullNumber: number, value: boolean) {
    const res = reviewResultsByPr[pullNumber];
    if (!res) return;
    const next: Record<string, boolean> = {};
    res.findings.forEach((f, i) => {
      next[findingKey(f, i)] = value;
    });
    selectedMapsByPr = { ...selectedMapsByPr, [pullNumber]: next };
  }

  onDestroy(() => {
    for (const timer of prPollTimers.values()) clearInterval(timer);
    prPollTimers.clear();
  });

  const filteredPrs = $derived(
    prSearch.trim()
      ? prs.filter((p) => {
          const q = prSearch.trim().toLowerCase();
          return (
            String(p.number).includes(q) ||
            p.title.toLowerCase().includes(q) ||
            p.author.toLowerCase().includes(q) ||
            p.headRef.toLowerCase().includes(q) ||
            p.labels.some((l) => l.toLowerCase().includes(q))
          );
        })
      : prs,
  );

  function prStatusKind(pr: PrListItem): 'merged' | 'draft' | 'closed' | 'open' {
    if (pr.merged) return 'merged';
    if (pr.draft) return 'draft';
    if (pr.state === 'closed') return 'closed';
    return 'open';
  }

  async function refreshRuns() {
    loadingRuns = true;
    try {
      runs = await listRuns();
      if (!selectedRun && runs.length > 0) selectedRun = runs[0];
    } catch (e) {
      error = (e as Error).message;
    } finally {
      loadingRuns = false;
    }
  }

  async function refreshPrs() {
    loadingPrs = true;
    error = null;
    try {
      const res = await listPrs(prState);
      prsConfigured = Boolean(res.repo && res.authenticated);
      prs = res.prs;
      if (!prsConfigured && mode === 'prs') {
        mode = 'local';
      }
      if (!selectedPr && prs.length > 0) {
        await openPr(prs[0].number);
      }
    } catch (e) {
      error = (e as Error).message;
    } finally {
      loadingPrs = false;
    }
  }

  async function setPrStateFilter(next: 'open' | 'closed' | 'all') {
    if (prState === next) return;
    prState = next;
    await refreshPrs();
  }

  async function openPr(number: number) {
    const seq = ++prLoadSeq;
    loadingPrDetail = true;
    error = null;
    try {
      const detail = await getPrDetail(number);
      if (seq === prLoadSeq) {
        selectedPr = detail;
      }
    } catch (e) {
      if (seq === prLoadSeq) {
        error = (e as Error).message;
      }
    } finally {
      if (seq === prLoadSeq) {
        loadingPrDetail = false;
      }
    }
  }

  async function openRun(id: string) {
    try {
      selectedRun = await getRun(id);
    } catch (e) {
      error = (e as Error).message;
    }
  }

  async function refreshAll() {
    try {
      ctx = await getContext();
    } catch (e) {
      error = (e as Error).message;
    }
    if (mode === 'prs') {
      await refreshPrs();
      if (selectedPr) await openPr(selectedPr.number);
    } else if (mode === 'runs') {
      await refreshRuns();
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    const target = e.target as HTMLElement | null;
    const isTyping =
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable);
    if (isTyping || e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === '1') mode = 'prs';
    else if (e.key === '2') mode = 'local';
    else if (e.key === '3') mode = 'runs';
    else if (e.key === '/' && mode === 'prs' && searchInputEl) {
      e.preventDefault();
      searchInputEl.focus();
    } else if ((e.key === 'j' || e.key === 'k') && mode === 'prs' && filteredPrs.length > 0) {
      const curIdx = filteredPrs.findIndex((p) => p.number === selectedPr?.number);
      const nextIdx =
        e.key === 'j'
          ? Math.min(filteredPrs.length - 1, curIdx < 0 ? 0 : curIdx + 1)
          : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
      const nextPr = filteredPrs[nextIdx];
      if (nextPr && nextPr.number !== selectedPr?.number) {
        void openPr(nextPr.number);
      }
    }
  }

  function findingCount(run: RunSummary): string {
    return run.findings.length === 0 ? 'clean' : `${run.findings.length} finding(s)`;
  }

  onMount(async () => {
    try {
      ctx = await getContext();
    } catch (e) {
      error = (e as Error).message;
    }
    await Promise.all([refreshPrs(), refreshRuns()]);
  });
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="app-shell">
  <header class="topbar">
    <div class="brand">
      <VorLogo variant="lockup" height={32} />
      <span class="repo-pill">
        {ctx?.repo ? `${ctx.repo.owner}/${ctx.repo.repo}` : 'local-only'}
      </span>
      <span class={`auth-pill ${ctx?.auth.authenticated ? 'ok' : 'warn'}`}>
        <span class="dot"></span>
        {ctx?.auth.authenticated ? ctx.auth.source : 'no token'}
      </span>
    </div>

    <nav class="segmented" aria-label="Workspace mode">
      <button class:active={mode === 'prs'} onclick={() => (mode = 'prs')}>
        <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
          <path
            d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354Z"
          />
        </svg>
        Pull Requests
      </button>
      <button class:active={mode === 'local'} onclick={() => (mode = 'local')}>
        <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
          <path
            d="M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Z"
          />
        </svg>
        Local Tree
      </button>
      <button class:active={mode === 'runs'} onclick={() => (mode = 'runs')}>
        <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
          <path
            d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm7-3.25v2.992l2.028.812a.75.75 0 0 1-.557 1.392l-2.5-1A.751.751 0 0 1 7 8.25v-3.5a.75.75 0 0 1 1.5 0Z"
          />
        </svg>
        Runs
      </button>
    </nav>

    <div class="topbar-right">
      <button class="btn-icon" title="Refresh (current view)" onclick={refreshAll}>
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
          <path d="M13.5 2.5v3h-3" />
        </svg>
      </button>
    </div>
  </header>

  {#if error}
    <p class="banner-error">{error}</p>
  {/if}

  <main class="workspace-grid">
    <aside class="sidebar">
      {#if mode === 'prs'}
        <div class="sidebar-top">
          <div class="sidebar-title-row">
            <span class="sidebar-label">Pull Requests</span>
            <span class="count-chip">{filteredPrs.length}</span>
          </div>
          <div class="segmented compact" role="tablist" aria-label="PR state filter">
            <button class:active={prState === 'open'} onclick={() => setPrStateFilter('open')}>
              Open
            </button>
            <button class:active={prState === 'closed'} onclick={() => setPrStateFilter('closed')}>
              Closed
            </button>
            <button class:active={prState === 'all'} onclick={() => setPrStateFilter('all')}>
              All
            </button>
          </div>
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
              bind:this={searchInputEl}
              class="search-input"
              type="text"
              bind:value={prSearch}
              placeholder="Filter PRs…  (/)"
            />
            {#if prSearch}
              <button class="search-clear" onclick={() => (prSearch = '')} aria-label="Clear filter">
                ×
              </button>
            {/if}
          </div>
        </div>

        <div class="sidebar-list">
          {#if !prsConfigured && !loadingPrs}
            <div class="card">
              <p class="dim" style="margin:0;">
                Set <code>GITHUB_TOKEN</code>, <code>GH_TOKEN</code>, or run
                <code>gh auth login</code> with a GitHub origin remote (or pass
                <code>--repo owner/repo</code>).
              </p>
            </div>
          {:else if loadingPrs}
            <p class="dim" style="padding:0.75rem;">Loading pull requests…</p>
          {:else if filteredPrs.length === 0}
            <p class="dim" style="padding:0.75rem;">No matching pull requests.</p>
          {:else}
            {#each filteredPrs as pr (pr.number)}
              {@const status = prStatusKind(pr)}
              <button
                class="pr-card"
                class:active={selectedPr?.number === pr.number}
                onclick={() => openPr(pr.number)}
              >
                <div class="pr-card-top">
                  <svg
                    class={`state-ico ${status}`}
                    viewBox="0 0 16 16"
                    width="14"
                    height="14"
                    fill="currentColor"
                    aria-hidden="true"
                  >
                    {#if status === 'merged'}
                      <path
                        d="M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218Z"
                      />
                    {:else}
                      <path
                        d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354Z"
                      />
                    {/if}
                  </svg>
                  <span class="pr-card-title">{pr.title}</span>
                </div>
                <div class="pr-card-meta">
                  <span class="pr-num">#{pr.number}</span>
                  <span>@{pr.author}</span>
                  <span class="branch-chip">{pr.headRef}</span>
                  <span>{formatRelativeTime(pr.updatedAt)}</span>
                </div>
                {#if pr.labels.length > 0}
                  <div class="label-row">
                    {#each pr.labels.slice(0, 3) as lbl (lbl)}
                      <span class="badge">{lbl}</span>
                    {/each}
                  </div>
                {/if}
              </button>
            {/each}
          {/if}
        </div>
      {:else if mode === 'local'}
        <div class="sidebar-top">
          <span class="sidebar-label">Local Workspace</span>
        </div>
        <div class="sidebar-list">
          {#if ctx?.localStatus}
            <div class="card kv-list">
              <div class="kv-row">
                <span class="kv-key">Branch</span>
                <span class="kv-val">{ctx.localStatus.branch}</span>
              </div>
              <div class="kv-row">
                <span class="kv-key">Status</span>
                <span class={`badge ${ctx.localStatus.dirty ? 'coral' : 'approved'}`}>
                  {ctx.localStatus.dirty ? 'dirty' : 'clean'}
                </span>
              </div>
              <div class="kv-row">
                <span class="kv-key">Files</span>
                <span class="kv-val">{ctx.localStatus.files.length}</span>
              </div>
              <div class="kv-row">
                <span class="kv-key">Changes</span>
                <span class="kv-val">
                  <span class="add">+{ctx.localStatus.additions}</span> /
                  <span class="del">-{ctx.localStatus.deletions}</span>
                </span>
              </div>
            </div>
          {:else}
            <p class="dim" style="padding:0.75rem;">Loading workspace…</p>
          {/if}
        </div>
      {:else}
        <div class="sidebar-top">
          <div class="sidebar-title-row">
            <span class="sidebar-label">Run History</span>
            <span class="count-chip">{runs.length}</span>
          </div>
        </div>
        <div class="sidebar-list">
          {#if loadingRuns}
            <p class="dim" style="padding:0.75rem;">Loading…</p>
          {:else if runs.length === 0}
            <div class="card">
              <p class="dim" style="margin:0;">
                No saved runs yet. Run <code>vor review</code> or click <strong>Review now</strong> in
                Local Tree.
              </p>
            </div>
          {:else}
            {#each runs as run (run.id)}
              <button
                class="pr-card"
                class:active={selectedRun?.id === run.id}
                onclick={() => openRun(run.id)}
              >
                <div class="pr-card-top">
                  <span class="pr-card-title">
                    {run.target === 'working-tree' ? 'Working tree' : `${run.base.ref} → ${run.head.ref}`}
                  </span>
                </div>
                <div class="pr-card-meta">
                  <span>{formatRelativeTime(run.timestamp)}</span>
                  <span class={`badge ${run.findings.length === 0 ? 'approved' : 'coral'}`}>
                    {findingCount(run)}
                  </span>
                  <span>${run.cost_usd.toFixed(4)}</span>
                </div>
              </button>
            {/each}
          {/if}
        </div>
      {/if}
    </aside>

    <section class="content-pane">
      {#if mode === 'prs'}
        {#if loadingPrDetail}
          <div class="empty-hero">
            <h3>Loading pull request…</h3>
            <p>Fetching metadata, unified diff, and review threads from GitHub.</p>
          </div>
        {:else if selectedPr}
          <PrWorkspace
            pr={selectedPr}
            onRefresh={() => openPr(selectedPr!.number)}
            reviewStore={{
              result: reviewResultsByPr[selectedPr.number] ?? null,
              selectedMap: selectedMapsByPr[selectedPr.number] ?? {},
              reviewing: Boolean(activeJobsByPr[selectedPr.number]?.running),
              logs: activeJobsByPr[selectedPr.number]?.logs ?? [],
              jobError: activeJobsByPr[selectedPr.number]?.error ?? null,
              startReview: () => runPrReviewPersistent(selectedPr!.number),
              toggleFinding: (key) => togglePrFinding(selectedPr!.number, key),
              setAllFindings: (val) => setAllPrFindings(selectedPr!.number, val),
            }}
          />
        {:else}
          <div class="empty-hero">
            <h3>Select a pull request</h3>
            <p>Pick any pull request on the left to inspect its diff, threads, and Vor findings.</p>
          </div>
        {/if}
      {:else if mode === 'local'}
        <LocalWorkspace
          status={ctx?.localStatus ?? null}
          onRunSaved={async (summary) => {
            selectedRun = summary;
            await refreshRuns();
          }}
        />
      {:else if selectedRun}
        <RunDetail run={selectedRun} />
      {:else}
        <div class="empty-hero">
          <VorLogo variant="mark" height={54} />
          <h3>No local runs yet</h3>
          <p>
            Past reviews saved to <code>~/.vor/runs</code> will appear here with severity breakdowns
            and inline suggestions.
          </p>
          <button class="btn-primary" onclick={() => (mode = 'local')}>Open Local Tree</button>
        </div>
      {/if}
    </section>
  </main>
</div>
