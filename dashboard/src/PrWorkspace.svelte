<script lang="ts">
  import { untrack } from 'svelte';
  import {
    postPrComment,
    replyToThread,
    submitPrReview,
    type PostedFinding,
    type PrDetail,
    type PrReviewResult,
    type ReviewLogEntry,
    type SummaryOnlyFinding,
  } from './api';
  import DiffViewer from './DiffViewer.svelte';
  import { formatRelativeTime, renderMarkdown } from './markdown';
  import VorLogo from './VorLogo.svelte';

  export interface PrReviewStoreSlice {
    result: PrReviewResult | null;
    selectedMap: Record<string, boolean>;
    selectedSummaryMap: Record<string, boolean>;
    reviewing: boolean;
    logs: ReviewLogEntry[];
    jobError: string | null;
    startReview: (opts?: { trustPrCode?: boolean }) => Promise<void>;
    toggleFinding: (key: string) => void;
    toggleSummaryFinding: (key: string) => void;
    setAllFindings: (value: boolean) => void;
  }

  let {
    pr,
    defaultTrustPrCode = false,
    onRefresh,
    reviewStore,
  }: {
    pr: PrDetail;
    defaultTrustPrCode?: boolean;
    onRefresh: () => Promise<void>;
    reviewStore: PrReviewStoreSlice;
  } = $props();

  let tab = $state<'overview' | 'diff' | 'threads' | 'review'>('overview');
  let selectedFilePath = $state('');
  let threadFilter = $state<'all' | 'vor' | 'human' | 'active' | 'outdated'>('all');
  let reviewEvent = $state<'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'>('COMMENT');
  let reviewBody = $state('');
  let submitting = $state(false);
  let newComment = $state('');
  let replyDrafts = $state<Record<number, string>>({});
  // Derive from server-configured default until the user toggles it explicitly
  // so `vor dashboard --trust-pr-code` is honored after async context loads.
  // addressing #5062978365 (Codex review).
  let trustPrCodeOverride = $state<boolean | null>(null);
  const trustPrCode = $derived(trustPrCodeOverride ?? defaultTrustPrCode);
  let message = $state<{ text: string; tone: 'error' | 'success' } | null>(null);

  function findingKey(f: PostedFinding, idx: number): string {
    return `${idx}:${f.file_path}:${f.line}:${f.title}`;
  }

  function summaryFindingKey(f: SummaryOnlyFinding, idx: number): string {
    return `${idx}:${f.kind}:${f.file_path}:${f.rule_id}:${f.title}`;
  }

  let lastPrNumber: number | null = null;

  $effect(() => {
    const prNum = pr.number;
    const files = pr.files;
    if (lastPrNumber !== prNum) {
      lastPrNumber = prNum;
      selectedFilePath = files[0]?.path ?? '';
      message = null;
      newComment = '';
      reviewBody = '';
      reviewEvent = 'COMMENT';
      replyDrafts = {};
      return;
    }
    // Preserve composer drafts and selected file across same-PR refreshes;
    // only fall back if the selected file disappeared from the updated diff.
    // addressing #5066730631 (Codex review).
    const currentPath = untrack(() => selectedFilePath);
    if (!currentPath || !files.some((f) => f.path === currentPath)) {
      selectedFilePath = files[0]?.path ?? '';
    }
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

  const reviewResult = $derived(reviewStore.result);
  const incompleteReview = $derived(
    Boolean(reviewResult && reviewResult.ended !== 'summary_posted'),
  );
  const summaryFindings = $derived(reviewResult?.summaryFindings ?? []);
  const selectedFindings = $derived(
    reviewResult
      ? reviewResult.findings.filter((f, i) => reviewStore.selectedMap[findingKey(f, i)] ?? true)
      : [],
  );
  const selectedSummaryFindings = $derived(
    summaryFindings.filter((f, i) => reviewStore.selectedSummaryMap[summaryFindingKey(f, i)] ?? true),
  );
  const totalFindingsCount = $derived((reviewResult?.findings.length ?? 0) + summaryFindings.length);
  const totalSelectedCount = $derived(selectedFindings.length + selectedSummaryFindings.length);

  // Anchor reviews (including approvals and summary-only reviews) to the commit
  // SHA actually reviewed, and detect base-only retargets too.
  // addressing #5062179370, #5063380501, #5068466434 (Codex review).
  const submissionCommitSha = $derived(reviewResult?.headSha ?? pr.headSha);
  const headMismatch = $derived(
    Boolean(reviewResult?.headSha && reviewResult.headSha !== pr.headSha),
  );
  const baseMismatch = $derived(
    Boolean(reviewResult?.baseSha && reviewResult.baseSha !== pr.baseSha),
  );
  const comparisonMatches = $derived(
    Boolean(
      reviewResult &&
        reviewResult.headSha === pr.headSha &&
        (!reviewResult.baseSha || reviewResult.baseSha === pr.baseSha),
    ),
  );
  const shaMismatch = $derived(headMismatch || baseMismatch);

  const severityCounts = $derived(
    (['critical', 'important', 'minor', 'nit'] as const).map((sev) => ({
      sev,
      count: reviewResult
        ? reviewResult.findings.filter((f) => f.severity === sev).length +
          summaryFindings.filter((f) => f.severity === sev).length
        : 0,
    })),
  );

  async function runReview() {
    message = null;
    tab = 'review';
    await reviewStore.startReview({ trustPrCode });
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
        commitId: submissionCommitSha,
        event: reviewEvent,
        body: reviewBody,
        comments: selectedFindings,
        ...(selectedSummaryFindings.length > 0
          ? { summaryFindings: selectedSummaryFindings }
          : {}),
      });
      const summaryNote =
        selectedSummaryFindings.length > 0
          ? `, ${selectedSummaryFindings.length} summary-only`
          : '';
      message = {
        text: `Submitted ${reviewEvent} review (#${res.reviewId}, ${res.commentCount} inline${summaryNote}).`,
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
      <button class="btn-primary" onclick={runReview} disabled={reviewStore.reviewing}>
        <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
          <path d="M4 2.5v11l9-5.5-9-5.5Z" />
        </svg>
        {reviewStore.reviewing ? 'Reviewing…' : 'Run Vor Review'}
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
      Vor Review <span class="tab-count">{totalFindingsCount}</span>
    </button>
  </div>

  {#if message}
    <div class={`toast ${message.tone}`}>{message.text}</div>
  {:else if reviewStore.jobError && tab === 'review'}
    <div class="toast error">{reviewStore.jobError}</div>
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
                <!-- Render non-empty submitted review bodies beneath each header so
                     summary-only approvals and change requests remain readable.
                     addressing #5066836758 (Codex review). -->
                <div>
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
                  {#if r.body.trim()}
                    <div class="md-prose" style="margin-top:0.35rem;font-size:0.78rem;">
                      <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                      {@html renderMarkdown(r.body)}
                    </div>
                  {/if}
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
    <!-- Restrict inline diff annotations to the reviewed head and base revision
         so refreshed or retargeted diffs never display stale findings.
         addressing #5063473530, #5068466434 (Codex review). -->
    <DiffViewer
      files={pr.files}
      bind:selectedFilePath
      findings={comparisonMatches ? reviewResult!.findings : []}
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
              {t.path}:{t.line ?? t.originalLine ?? '?'}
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
    {#if reviewStore.reviewing}
      <div class="card">
        <div class="card-head">
          <h3>Running Vor Review…</h3>
          <span class="badge coral">live</span>
        </div>
        <pre class="log-console">{reviewStore.logs.map((l) => `[${l.level}] ${l.message}`).join('\n') || 'Waiting for orchestrator logs…'}</pre>
      </div>
    {:else if !reviewResult}
      <div class="empty-hero">
        <VorLogo variant="mark" height={58} />
        <h3>Ready to review PR #{pr.number}</h3>
        <p>
          Runs deterministic scanners and the LLM agent in dry-run mode. Nothing posts to GitHub
          until you triage and submit your review.
        </p>
        <label class="triage-label" style="justify-content:center;margin-bottom:0.5rem;">
          <input
            type="checkbox"
            checked={trustPrCode}
            onchange={(e) => (trustPrCodeOverride = e.currentTarget.checked)}
          />
          <span class="dim">Trust PR checkout (run local linters &amp; coverage tools)</span>
        </label>
        <button class="btn-primary" onclick={runReview}>Run Vor Review</button>
      </div>
    {:else}
      <!-- Warn on early termination (budget_exceeded, max_turns, output_truncated, etc.)
           and surface summaryBody so partial reviews are not mistaken for clean runs.
           addressing #5063135285 (Codex review). -->
      {#if incompleteReview && reviewResult}
        <div class="toast error" style="margin-bottom:0.75rem;">
          Review ended early ({reviewResult.ended}). Coverage may be incomplete — verify carefully
          before approving or submitting.
        </div>
      {/if}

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
        <div style="display:flex;align-items:center;gap:0.5rem;">
          <span class="dim">
            {totalSelectedCount} of {totalFindingsCount} finding(s) selected to post
          </span>
          <span class={`badge ${incompleteReview ? 'coral' : 'vor'}`}>{reviewResult.ended}</span>
        </div>
        <div style="display:flex;gap:0.4rem;">
          <button class="btn-pill" onclick={() => reviewStore.setAllFindings(true)}>
            Select All
          </button>
          <button class="btn-pill" onclick={() => reviewStore.setAllFindings(false)}>Clear</button>
        </div>
      </div>

      {#if reviewResult.summaryBody}
        <details class="card" open={incompleteReview} style="margin-top:0.5rem;">
          <summary style="cursor:pointer;font-weight:600;">Review Summary</summary>
          <div class="md-prose" style="margin-top:0.5rem;">
            <!-- eslint-disable-next-line svelte/no-at-html-tags -->
            {@html renderMarkdown(reviewResult.summaryBody)}
          </div>
        </details>
      {/if}

      {#each reviewResult.findings as f, idx (findingKey(f, idx))}
        <article class={`finding ${f.severity}`}>
          <div class="finding-head">
            <label class="triage-label">
              <input
                type="checkbox"
                checked={reviewStore.selectedMap[findingKey(f, idx)] ?? true}
                onchange={() => reviewStore.toggleFinding(findingKey(f, idx))}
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

      {#if summaryFindings.length > 0}
        <div class="card-head" style="margin-bottom:0;">
          <span class="dim">Summary-Only Findings (Non-Inline)</span>
        </div>
        {#each summaryFindings as sf, idx (summaryFindingKey(sf, idx))}
          <article class={`finding ${sf.severity}`}>
            <div class="finding-head">
              <label class="triage-label">
                <input
                  type="checkbox"
                  checked={reviewStore.selectedSummaryMap[summaryFindingKey(sf, idx)] ?? true}
                  onchange={() => reviewStore.toggleSummaryFinding(summaryFindingKey(sf, idx))}
                />
                <span class={`sev-tag ${sf.severity}`}>
                  {sf.severity} · {sf.category} · {sf.kind === 'binary' ? 'binary' : 'rename'}
                </span>
                <span class="finding-title">{sf.title}</span>
              </label>
              <span class="loc-btn">{sf.file_path}</span>
            </div>
            <p style="margin:0;color:var(--text-secondary);">{sf.description}</p>
          </article>
        {/each}
      {/if}

      <div class="card">
        <div class="card-head">
          <h3>Submit Review to GitHub</h3>
          <span class="badge vor">
            {selectedFindings.length} inline{selectedSummaryFindings.length > 0
              ? ` + ${selectedSummaryFindings.length} summary-only`
              : ''} selected
          </span>
        </div>
        {#if shaMismatch}
          <div class="toast error" style="margin-bottom:0.75rem;">
            {#if headMismatch}
              Reviewed commit {submissionCommitSha.slice(0, 7)} differs from displayed PR head
              {pr.headSha.slice(0, 7)}. Review will be anchored to {submissionCommitSha.slice(0, 7)}.
            {:else}
              Base changed from {reviewResult?.baseSha?.slice(0, 7)} to {pr.baseSha.slice(0, 7)} —
              re-run review before submitting.
            {/if}
          </div>
        {/if}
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
