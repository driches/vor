<script lang="ts">
  import { onMount } from 'svelte';
  import {
    getArchitecture,
    getReferences,
    getRun,
    listRuns,
    review,
    type ArchitectureStatus,
    type ReferencesStatus,
    type RunSummary,
  } from './api';
  import RunDetail from './RunDetail.svelte';

  let activeTab = $state<'runs' | 'architecture' | 'references'>('runs');
  let runs = $state<RunSummary[]>([]);
  let selected = $state<RunSummary | null>(null);
  let loading = $state(true);
  let reviewing = $state(false);
  let error = $state<string | null>(null);
  let target = $state<'auto' | 'working-tree' | 'range'>('auto');

  let arch = $state<ArchitectureStatus | null>(null);
  let archLoading = $state(false);
  let archError = $state<string | null>(null);

  let refs = $state<ReferencesStatus | null>(null);
  let refsLoading = $state(false);
  let refsError = $state<string | null>(null);

  async function refresh() {
    loading = true;
    error = null;
    try {
      runs = await listRuns();
      if (!selected && runs.length > 0) selected = runs[0];
    } catch (e) {
      error = (e as Error).message;
    } finally {
      loading = false;
    }
  }

  async function loadArchitecture() {
    archLoading = true;
    archError = null;
    try {
      arch = await getArchitecture();
    } catch (e) {
      archError = (e as Error).message;
    } finally {
      archLoading = false;
    }
  }

  async function loadReferences() {
    refsLoading = true;
    refsError = null;
    try {
      refs = await getReferences();
    } catch (e) {
      refsError = (e as Error).message;
    } finally {
      refsLoading = false;
    }
  }

  function switchTab(tab: 'runs' | 'architecture' | 'references') {
    activeTab = tab;
    if (tab === 'architecture' && !arch && !archLoading) {
      void loadArchitecture();
    } else if (tab === 'references' && !refs && !refsLoading) {
      void loadReferences();
    }
  }

  async function open(id: string) {
    try {
      selected = await getRun(id);
    } catch (e) {
      error = (e as Error).message;
    }
  }

  async function runReview() {
    reviewing = true;
    error = null;
    try {
      const record = await review({ target });
      selected = record;
      await refresh();
    } catch (e) {
      error = (e as Error).message;
    } finally {
      reviewing = false;
    }
  }

  function runMetaSummary(run: RunSummary): string {
    const base =
      run.target === 'working-tree' ? 'worktree' : `${run.base.ref}→${run.head.ref}`;
    const count = run.findings.length === 0 ? 'clean' : `${run.findings.length} finding(s)`;
    const extras: string[] = [];
    if (run.architecture_findings) extras.push(`arch:${run.architecture_findings}`);
    if (run.reference_docs_read) extras.push(`refs:${run.reference_docs_read}`);
    const suffix = extras.length > 0 ? ` · ${extras.join(' · ')}` : '';
    return `${base} · ${count}${suffix} · $${run.cost_usd.toFixed(4)}`;
  }

  onMount(refresh);
</script>

<header>
  <div class="header-left">
    <h1>VOR</h1>
    <nav class="tabs" aria-label="Dashboard sections">
      <button
        class="tab"
        class:active={activeTab === 'runs'}
        onclick={() => switchTab('runs')}
      >
        Runs
      </button>
      <button
        class="tab"
        class:active={activeTab === 'architecture'}
        onclick={() => switchTab('architecture')}
      >
        Architecture
      </button>
      <button
        class="tab"
        class:active={activeTab === 'references'}
        onclick={() => switchTab('references')}
      >
        References
      </button>
    </nav>
  </div>
  <div class="controls">
    {#if activeTab === 'runs'}
      <select bind:value={target} disabled={reviewing}>
        <option value="auto">auto-detect</option>
        <option value="working-tree">working tree</option>
        <option value="range">branch range</option>
      </select>
      <button onclick={runReview} disabled={reviewing}>
        {reviewing ? 'Reviewing…' : 'Review now'}
      </button>
    {:else if activeTab === 'architecture'}
      <button onclick={loadArchitecture} disabled={archLoading}>
        {archLoading ? 'Checking…' : 'Refresh'}
      </button>
    {:else}
      <button onclick={loadReferences} disabled={refsLoading}>
        {refsLoading ? 'Loading…' : 'Refresh'}
      </button>
    {/if}
  </div>
</header>

{#if activeTab === 'runs'}
  {#if error}
    <p class="error">{error}</p>
  {/if}

  <main>
    <aside>
      <h2>Runs</h2>
      {#if loading}
        <p class="dim">Loading…</p>
      {:else if runs.length === 0}
        <p class="dim">No runs yet. Click “Review now”.</p>
      {:else}
        <ul>
          {#each runs as run (run.id)}
            <li>
              <button
                class="run"
                class:active={selected?.id === run.id}
                onclick={() => open(run.id)}
              >
                <span class="when">{new Date(run.timestamp).toLocaleString()}</span>
                <span class="meta">{runMetaSummary(run)}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </aside>

    <section>
      {#if selected}
        <RunDetail run={selected} />
      {:else}
        <p class="dim">Select a run, or start one.</p>
      {/if}
    </section>
  </main>
{:else if activeTab === 'architecture'}
  <div class="panel-view">
    {#if archError}
      <p class="error">{archError}</p>
    {:else if archLoading && !arch}
      <p class="dim">Running deterministic architecture check…</p>
    {:else if arch && !arch.enabled}
      <p class="dim">
        Architecture enforcement is not enabled. Run <code>vor arch init --detect --write</code>
        or enable <code>architecture:</code> in <code>.vor.yml</code>.
      </p>
    {:else if arch}
      <div class="view-head">
        <h2>Architecture ({arch.preset})</h2>
        <span class={arch.passed ? 'badge-pass' : 'badge-fail'}>
          {arch.passed ? 'PASS' : 'FAIL'}
        </span>
      </div>
      <div class="stat-grid">
        <div class="stat"><span class="dim">Files scanned</span><strong>{arch.files_scanned}</strong></div>
        <div class="stat"><span class="dim">Layers matched</span><strong>{arch.layers_matched}</strong></div>
        <div class="stat"><span class="dim">Contexts matched</span><strong>{arch.contexts_matched}</strong></div>
        <div class="stat"><span class="dim">Unclassified</span><strong>{arch.unclassified_files_count ?? 0}</strong></div>
        <div class="stat"><span class="dim">Baselined</span><strong>{arch.suppressed_by_baseline ?? 0}</strong></div>
        <div class="stat"><span class="dim">Stale baseline</span><strong>{arch.stale_baseline_count ?? 0}</strong></div>
      </div>

      {#if arch.unclassified_dirs && arch.unclassified_dirs.length > 0}
        <p class="dim">
          Top unclassified dirs: {arch.unclassified_dirs.slice(0, 6).map((d) => `${d.dir} (${d.count})`).join(', ')}
        </p>
      {/if}

      {#if arch.warnings && arch.warnings.length > 0}
        {#each arch.warnings as w (w)}
          <p class="error">{w}</p>
        {/each}
      {/if}

      {#if !arch.violations || arch.violations.length === 0}
        <p class="clean">No architecture violations found.</p>
      {:else}
        {#each arch.violations as v (v.rule_id + ':' + v.file_path + ':' + v.line)}
          <article class={`finding ${v.severity}`}>
            <div class="finding-head">
              <span class="title">[{v.severity}] {v.title}</span>
              <span class="loc">{v.file_path}:{v.line}</span>
            </div>
            <p class="meta">rule: {v.rule_id} · import: {v.specifier}</p>
            <p class="why">{v.description}</p>
          </article>
        {/each}
      {/if}
    {/if}
  </div>
{:else}
  <div class="panel-view">
    {#if refsError}
      <p class="error">{refsError}</p>
    {:else if refsLoading && !refs}
      <p class="dim">Loading configured reference docs…</p>
    {:else if refs && !refs.enabled}
      <p class="dim">
        Reference documentation is not enabled in <code>.vor.yml</code> (<code>references.enabled: true</code>).
      </p>
    {:else if refs}
      <div class="view-head">
        <h2>References ({refs.docs.length})</h2>
        {#if refs.corpus_digest}
          <span class="meta">digest: {refs.corpus_digest.slice(0, 12)}</span>
        {/if}
      </div>
      {#if refs.cache_stats}
        <div class="stat-grid">
          <div class="stat"><span class="dim">Inline bytes</span><strong>{refs.total_inline_bytes ?? 0}</strong></div>
          <div class="stat"><span class="dim">Total bytes</span><strong>{refs.total_bytes ?? 0}</strong></div>
          <div class="stat"><span class="dim">Cache hits</span><strong>{refs.cache_stats.hits}</strong></div>
          <div class="stat"><span class="dim">Revalidated</span><strong>{refs.cache_stats.revalidated}</strong></div>
          <div class="stat"><span class="dim">Misses</span><strong>{refs.cache_stats.misses}</strong></div>
          <div class="stat"><span class="dim">Stale</span><strong>{refs.cache_stats.stale_fallbacks}</strong></div>
        </div>
      {/if}

      {#if refs.warnings && refs.warnings.length > 0}
        {#each refs.warnings as w (w)}
          <p class="error">{w}</p>
        {/each}
      {/if}

      {#if refs.docs.length === 0}
        <p class="dim">No reference documents loaded.</p>
      {:else}
        <table class="data-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Title</th>
              <th>Kind</th>
              <th>Placement</th>
              <th>Bytes</th>
              <th>Applies To</th>
            </tr>
          </thead>
          <tbody>
            {#each refs.docs as doc (doc.id)}
              <tr>
                <td class="loc">{doc.id}</td>
                <td>{doc.title}</td>
                <td>{doc.kind}</td>
                <td>{doc.placement}</td>
                <td>{doc.byte_length}</td>
                <td class="meta">{doc.applies_to ? doc.applies_to.join(', ') : '*'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    {/if}
  </div>
{/if}
