<script lang="ts">
  import {
    getJob,
    postPrComment,
    replyToThread,
    startPrReview,
    submitPrReview,
    type PostedFinding,
    type PrDetail,
    type PrReviewResult,
    type ReviewLogEntry,
  } from './api';
  import DiffViewer from './DiffViewer.svelte';
  import { formatRelativeTime, renderMarkdown } from './markdown';
  import VorLogo from './VorLogo.svelte';

  let {
    pr,
    onRefresh,
  }: {
    pr: PrDetail;
    onRefresh: () => Promise<void>;
  } = $props();

  let tab = $state<'overview' | 'diff' | 'threads' | 'review'>('overview');
  let selectedFilePath = $state('');
  let threadFilter = $state<'all' | 'vor' | 'human' | 'active' | 'outdated'>('all');
  let reviewing = $state(false);
  let logs = $state<ReviewLogEntry[]>([]);
  let reviewResultsByPr = $state<Record<number, PrReviewResult>>({});
  let selectedMapsByPr = $state<Record<number, Record<string, boolean>>>({});
  let reviewEvent = $state<'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'>('COMMENT');
  let reviewBody = $state('');
  let submitting = $state(false);
  let newComment = $state('');
  let replyDrafts = $state<Record<number, string>>({});
  let message = $state<{ text: string; tone: 'error' | 'success' } | null>(null);
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const reviewResult = $derived(reviewResultsByPr[pr.number] ?? null);
  const selectedMap = $derived(selectedMapsByPr[pr.number] ?? {});

  function findingKey(f: PostedFinding, idx: number): string {
    return `${idx}:${f.file_path}:${f.line}:${f.title}`;
  }

  $effect(() => {
    const _prNum = pr.number;
    void _prNum;
    selectedFilePath = pr.files[0]?.path ?? '';
    message = null;
    logs = [];
    newComment = '';
    reviewBody = '';
    reviewEvent = 'COMMENT';
    return () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };
  });

  const statusKind = $derived(
    pr.merged ? 'merged' : pr.draft ? 'draft' : pr.state === 'closed' ? 'closed' : 'open',
  );

  const totalDiff = $derived(Math.max(1, pr.additions + pr.deletions));
  const plusPct = $derived(Math.round((pr.additions / totalDiff) * 100));
  const minusPct = $derived(100 - plusPct);

  const filteredThreads = $derived(
    pr.threads.filter((t) => {
      if (threadFilter === 'vor') return t.isVorFinding;
      if (threadFilter === 'human') return !t.isVorFinding;
      if (threadFilter === 'active') return !t.outdated;
      if (threadFilter === 'outdated') return t.outdated;
      return true;
    }),
  );

  const selectedFindings = $derived(
    reviewResult
      ? reviewResult.findings.filter((f, i) => selectedMap[findingKey(f, i)] ?? true)
      : [],
  );

  const severityCounts = $derived(
    (['critical', 'important', 'minor', 'nit'] as const).map((sev) => ({
      sev,
      count: reviewResult ? reviewResult.findings.filter((f) => f.severity === sev).length : 0,
    })),
  );

  async function runReview() {
    reviewing = true;
    message = null;
    logs = [];
    tab = 'review';
    const activePrNum = pr.number;
    try {
      const { jobId } = await startPrReview(activePrNum);
      pollTimer = setInterval(async () => {
        try {
          const job = await getJob(jobId);
          logs = job.logs;
          if (job.status === 'done') {
            if (pollTimer) clearInterval(pollTimer);
            pollTimer = null;
            reviewing = false;
            const res = job.result as PrReviewResult;
            reviewResultsByPr = { ...reviewResultsByPr, [activePrNum]: res };
            const nextMap: Record<string, boolean> = {};
            res.findings.forEach((f, i) => {
              nextMap[findingKey(f, i)] = true;
            });
            selectedMapsByPr = { ...selectedMapsByPr, [activePrNum]: nextMap };
            if (pr.number === activePrNum) {
              message = {
                text: `Review complete: ${res.findings.length} finding(s), $${res.costUsd.toFixed(4)}`,
                tone: 'success',
              };
            }
          } else if (job.status === 'error') {
            if (pollTimer) clearInterval(pollTimer);
            pollTimer = null;
            reviewing = false;
            if (pr.number === activePrNum) {
              message = { text: job.error ?? 'Review failed.', tone: 'error' };
            }
          }
        } catch (err) {
          if (pollTimer) clearInterval(pollTimer);
          pollTimer = null;
          reviewing = false;
          if (pr.number === activePrNum) {
            message = { text: (err as Error).message, tone: 'error' };
          }
        }
      }, 600);
    } catch (err) {
      reviewing = false;
      message = { text: (err as Error).message, tone: 'error' };
    }
  }

  function setAll(val: boolean) {
    if (!reviewResult) return;
    const next: Record<string, boolean> = {};
    reviewResult.findings.forEach((f, i) => {
      next[findingKey(f, i)] = val;
    });
    selectedMapsByPr = { ...selectedMapsByPr, [pr.number]: next };
  }

  function jumpToFile(path: string) {
    selectedFilePath = path;
    tab = 'diff';
  }

  async function handleSubmitReview() {
    submitting = true;
    message = null;
    try {
      const res = await submitPrReview(pr.number, {
        commitId: pr.headSha,
        event: reviewEvent,
        body: reviewBody,
        comments: selectedFindings,
      });
      message = {
        text: `Submitted ${reviewEvent} review (#${res.reviewId}, ${res.commentCount} inline).`,
        tone: 'success',
      };
      reviewBody = '';
      await onRefresh();
    } catch (err) {
      message = { text: (err as Error).message, tone: 'error' };
    } finally {
      submitting = false;
    }
  }

  async function handleReply(commentId: number) {
    const text = (replyDrafts[commentId] ?? '').trim();
    if (!text) return;
    message = null;
    try {
      await replyToThread(pr.number, commentId, text);
      replyDrafts = { ...replyDrafts, [commentId]: '' };
      message = { text: 'Reply posted.', tone: 'success' };
      await onRefresh();
    } catch (err) {
      message = { text: (err as Error).message, tone: 'error' };
    }
  }

  async function handlePostComment() {
    const text = newComment.trim();
    if (!text) return;
    message = null;
    try {
      await postPrComment(pr.number, text);
      newComment = '';
      message = { text: 'Comment posted.', tone: 'success' };
      await onRefresh();
    } catch (err) {
      message = { text: (err as Error).message, tone: 'error' };
    }
  }
</script>

<div class="pr-workspace">
  <div class="pr-hero">
    <div class="pr-hero-main">
      <div class="pr-hero-eyebrow">
        <span class={`status-badge ${statusKind}`}>{statusKind}</span>
        <span class="pr-num" style="font-size:0.84rem;">#{pr.number}</span>
        {#each pr.labels as lbl (lbl)}
          <span class="badge">{lbl}</span>
        {/each}
      </div>
      <h2>{pr.title}</h2>
      <div class="pr-hero-meta">
        <span><strong>@{pr.author}</strong></span>
        <span class="branch-flow">
          <span>{pr.baseRef}</span>
          <span class="arrow">←</span>
          <span>{pr.headRef}</span>
        </span>
        <span class="diffstat">
          <span class="add">+{pr.additions.toLocaleString()}</span>
          <span class="del">-{pr.deletions.toLocaleString()}</span>
          <span class="diffstat-bar" aria-hidden="true">
            <span class="diffstat-plus" style={`width:${plusPct}%`}></span>
            <span class="diffstat-minus" style={`width:${minusPct}%`}></span>
          </span>
        </span>
      </div>
    </div>

    <div class="pr-hero-actions">
      <a class="btn-ghost" href={pr.htmlUrl} target="_blank" rel="noreferrer">
        GitHub
        <svg
          viewBox="0 0 16 16"
          width="12"
          height="12"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          aria-hidden="true"
        >
          <path d="M6 3h7v7M13 3 6.5 9.5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </a>
      <button class="btn-primary" onclick={runReview} disabled={reviewing}>
        <svg
          viewBox="0 0 16 16"
          width="13"
          height="13"
          fill="currentColor"
          aria-hidden="true"
        >
          <path d="M4 2.5v11l9-5.5-9-5.5Z" />
        </svg>
        {reviewing ? 'Reviewing…' : 'Run Vor Review'}
      </button>
    </div>
  </div>

  <div class="tabbar" role="tablist">
    <button class:active={tab === 'overview'} onclick={() => (tab = 'overview')}>Overview</button>
    <button class:active={tab === 'diff'} onclick={() => (tab = 'diff')}>
      Files & Diff <span class="tab-count">{pr.files.length}</span>
    </button>
    <button class:active={tab === 'threads'} onclick={() => (tab = 'threads')}>
      Threads <span class="tab-count">{pr.threads.length}</span>
    </button>
    <button class:active={tab === 'review'} onclick={() => (tab = 'review')}>
      Vor Review <span class="tab-count">{reviewResult?.findings.length ?? 0}</span>
    </button>
  </div>

  {#if message}
    <div class={`toast ${message.tone}`}>{message.text}</div>
  {/if}

  {#if tab === 'overview'}
    <div class="overview-grid">
      <div class="overview-main">
        <div class="card">
          <div class="card-head">
            <h3>Description</h3>
          </div>
          <div class="md-prose">
            <!-- eslint-disable-next-line svelte/no-at-html-tags -->
            {@html renderMarkdown(pr.body)}
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <h3>Conversation ({pr.issueComments.length})</h3>
          </div>
          {#if pr.issueComments.length === 0}
            <p class="dim" style="margin:0;">No general conversation comments yet.</p>
          {:else}
            {#each pr.issueComments as c (c.id)}
              <div class="comment-item">
                <span class="avatar">{c.author.slice(0, 1)}</span>
                <div class="comment-body">
                  <div class="comment-head">
                    <strong>@{c.author}</strong>
                    <span class="dim">{formatRelativeTime(c.createdAt)}</span>
                  </div>
                  <div class="md-prose">
                    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                    {@html renderMarkdown(c.body)}
                  </div>
                </div>
              </div>
            {/each}
          {/if}
          <div class="composer">
            <textarea
              bind:value={newComment}
              rows="3"
              placeholder="Write a general pull request comment…"
            ></textarea>
            <div class="composer-actions">
              <button
                class="btn-primary"
                onclick={handlePostComment}
                disabled={!newComment.trim()}
              >
                Post Comment
              </button>
            </div>
          </div>
        </div>
      </div>

      <aside class="overview-aside">
        <div class="card">
          <div class="card-head">
            <h3>Reviews ({pr.reviews.length})</h3>
          </div>
          {#if pr.reviews.length === 0}
            <p class="dim" style="margin:0;">No submitted reviews yet.</p>
          {:else}
            <div class="kv-list">
              {#each pr.reviews as r (r.id)}
                <div class="kv-row">
                  <span style="display:flex;align-items:center;gap:0.4rem;">
                    <span class={`avatar ${r.isVor ? 'vor' : ''}`}>{r.author.slice(0, 1)}</span>
                    <span style="font-size:0.78rem;">@{r.author}</span>
                    {#if r.isVor}<span class="badge vor">VOR</span>{/if}
                  </span>
                  <span
                    class={`badge ${
                      r.state === 'APPROVED'
                        ? 'approved'
                        : r.state === 'CHANGES_REQUESTED'
                          ? 'changes'
                          : ''
                    }`}
                  >
                    {r.state}
                  </span>
                </div>
              {/each}
            </div>
          {/if}
        </div>

        <div class="card">
          <div class="card-head">
            <h3>Details</h3>
          </div>
          <div class="kv-list">
            <div class="kv-row">
              <span class="kv-key">Files</span>
              <span class="kv-val">{pr.changedFilesCount}</span>
            </div>
            <div class="kv-row">
              <span class="kv-key">Threads</span>
              <span class="kv-val">{pr.threads.length}</span>
            </div>
            <div class="kv-row">
              <span class="kv-key">Base SHA</span>
              <span class="kv-val">{pr.baseSha.slice(0, 7)}</span>
            </div>
            <div class="kv-row">
              <span class="kv-key">Head SHA</span>
              <span class="kv-val">{pr.headSha.slice(0, 7)}</span>
            </div>
          </div>
        </div>
      </aside>
    </div>
  {:else if tab === 'diff'}
    <DiffViewer
      files={pr.files}
      bind:selectedFilePath
      findings={reviewResult?.findings ?? []}
      threads={pr.threads}
    />
  {:else if tab === 'threads'}
    <div class="filter-bar">
      <button class="btn-pill" class:active={threadFilter === 'all'} onclick={() => (threadFilter = 'all')}>
        All ({pr.threads.length})
      </button>
      <button class="btn-pill" class:active={threadFilter === 'vor'} onclick={() => (threadFilter = 'vor')}>
        VOR ({pr.threads.filter((t) => t.isVorFinding).length})
      </button>
      <button class="btn-pill" class:active={threadFilter === 'human'} onclick={() => (threadFilter = 'human')}>
        Human ({pr.threads.filter((t) => !t.isVorFinding).length})
      </button>
      <button class="btn-pill" class:active={threadFilter === 'active'} onclick={() => (threadFilter = 'active')}>
        Active ({pr.threads.filter((t) => !t.outdated).length})
      </button>
      <button class="btn-pill" class:active={threadFilter === 'outdated'} onclick={() => (threadFilter = 'outdated')}>
        Outdated ({pr.threads.filter((t) => t.outdated).length})
      </button>
    </div>

    {#if filteredThreads.length === 0}
      <div class="empty-hero">
        <h3>No matching threads</h3>
        <p>Try clearing the filter or run a Vor review to generate inline findings.</p>
      </div>
    {:else}
      {#each filteredThreads as t (t.id)}
        <div class="card">
          <div class="card-head">
            <button class="loc-btn" onclick={() => jumpToFile(t.path)}>
              {t.path}:{t.line ?? '?'}
            </button>
            <div style="display:flex;gap:0.35rem;">
              {#if t.isVorFinding}<span class="badge vor">VOR</span>{/if}
              {#if t.outdated}<span class="badge">outdated</span>{/if}
            </div>
          </div>
          {#each t.comments as c (c.id)}
            <div class="comment-item">
              <span class={`avatar ${t.isVorFinding && c.id === t.comments[0]?.id ? 'vor' : ''}`}>
                {c.author.slice(0, 1)}
              </span>
              <div class="comment-body">
                <div class="comment-head">
                  <strong>@{c.author}</strong>
                  <span class="dim">{formatRelativeTime(c.createdAt)}</span>
                </div>
                <div class="md-prose">
                  <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                  {@html renderMarkdown(c.body)}
                </div>
              </div>
            </div>
          {/each}
          {#if t.comments[0]}
            <div class="composer">
              <div style="display:flex;gap:0.5rem;">
                <input
                  class="text-input"
                  type="text"
                  placeholder="Reply to this thread…"
                  value={replyDrafts[t.comments[0].id] ?? ''}
                  oninput={(e) => {
                    const target = e.currentTarget as HTMLInputElement;
                    replyDrafts = { ...replyDrafts, [t.comments[0].id]: target.value };
                  }}
                />
                <button class="btn-ghost" onclick={() => handleReply(t.comments[0].id)}>
                  Reply
                </button>
              </div>
            </div>
          {/if}
        </div>
      {/each}
    {/if}
  {:else if tab === 'review'}
    {#if reviewing}
      <div class="card">
        <div class="card-head">
          <h3>Running Vor Review…</h3>
          <span class="badge coral">live</span>
        </div>
        <pre class="log-console">{logs.map((l) => `[${l.level}] ${l.message}`).join('\n') || 'Waiting for orchestrator logs…'}</pre>
      </div>
    {:else if !reviewResult}
      <div class="empty-hero">
        <VorLogo variant="mark" height={58} />
        <h3>Ready to review PR #{pr.number}</h3>
        <p>
          Runs deterministic scanners and the LLM agent in dry-run mode. Nothing posts to GitHub
          until you triage and submit your review.
        </p>
        <button class="btn-primary" onclick={runReview}>Run Vor Review</button>
      </div>
    {:else}
      <div class="kpi-grid">
        {#each severityCounts as item (item.sev)}
          <div class={`kpi-card ${item.sev}`}>
            <span class="kpi-val">{item.count}</span>
            <span class="kpi-lbl">{item.sev}</span>
          </div>
        {/each}
        <div class="kpi-card">
          <span class="kpi-val">{reviewResult.turns}</span>
          <span class="kpi-lbl">turns</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-val">${reviewResult.costUsd.toFixed(4)}</span>
          <span class="kpi-lbl">cost</span>
        </div>
      </div>

      <div class="card-head" style="margin-bottom:0;">
        <span class="dim">
          {selectedFindings.length} of {reviewResult.findings.length} finding(s) selected to post
        </span>
        <div style="display:flex;gap:0.4rem;">
          <button class="btn-pill" onclick={() => setAll(true)}>Select All</button>
          <button class="btn-pill" onclick={() => setAll(false)}>Clear</button>
        </div>
      </div>

      {#each reviewResult.findings as f, idx (findingKey(f, idx))}
        <article class={`finding ${f.severity}`}>
          <div class="finding-head">
            <label class="triage-label">
              <input
                type="checkbox"
                checked={selectedMap[findingKey(f, idx)] ?? true}
                onchange={() => {
                  const k = findingKey(f, idx);
                  const currentMap = selectedMapsByPr[pr.number] ?? {};
                  selectedMapsByPr = {
                    ...selectedMapsByPr,
                    [pr.number]: { ...currentMap, [k]: !(currentMap[k] ?? true) },
                  };
                }}
              />
              <span class={`sev-tag ${f.severity}`}>{f.severity} · {f.category}</span>
              <span class="finding-title">{f.title}</span>
            </label>
            <button class="loc-btn" onclick={() => jumpToFile(f.file_path)}>
              {f.file_path}:{f.line}
            </button>
          </div>
          <p style="margin:0;color:var(--text-secondary);">{f.why_it_matters}</p>
          {#if f.remediation}
            <p class="remediation"><strong>Suggested refactor:</strong> {f.remediation}</p>
          {/if}
          {#if f.suggestion}
            <pre class="suggestion">{f.suggestion}</pre>
          {/if}
        </article>
      {/each}

      <div class="card">
        <div class="card-head">
          <h3>Submit Review to GitHub</h3>
          <span class="badge vor">{selectedFindings.length} inline selected</span>
        </div>
        <div class="segmented" style="margin-bottom:0.75rem;">
          <button class:active={reviewEvent === 'COMMENT'} onclick={() => (reviewEvent = 'COMMENT')}>
            Comment
          </button>
          <button class:active={reviewEvent === 'APPROVE'} onclick={() => (reviewEvent = 'APPROVE')}>
            Approve
          </button>
          <button
            class:active={reviewEvent === 'REQUEST_CHANGES'}
            onclick={() => (reviewEvent = 'REQUEST_CHANGES')}
          >
            Request Changes
          </button>
        </div>
        <textarea bind:value={reviewBody} rows="3" placeholder="Optional review summary…"></textarea>
        <div class="composer-actions" style="margin-top:0.65rem;">
          <button class="btn-primary" onclick={handleSubmitReview} disabled={submitting}>
            {submitting ? 'Submitting…' : 'Submit Review'}
          </button>
        </div>
      </div>
    {/if}
  {/if}
</div>
