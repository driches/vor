<script lang="ts">
  import type { RunFinding, RunSummary } from './api';
  import { formatRelativeTime } from './markdown';

  let { run }: { run: RunSummary } = $props();

  const ORDER: RunFinding['severity'][] = ['critical', 'important', 'minor', 'nit'];

  const counts = $derived(
    ORDER.map((sev) => ({
      sev,
      count: run.findings.filter((f) => f.severity === sev).length,
    })),
  );

  const grouped = $derived(
    ORDER.map((sev) => ({ sev, items: run.findings.filter((f) => f.severity === sev) })).filter(
      (g) => g.items.length > 0,
    ),
  );
</script>

<div class="pr-workspace">
  <div class="pr-hero">
    <div class="pr-hero-main">
      <div class="pr-hero-eyebrow">
        <span class={`status-badge ${run.findings.length === 0 ? 'open' : 'draft'}`}>
          {run.ended}
        </span>
        <span class="dim">{formatRelativeTime(run.timestamp)}</span>
      </div>
      <h2>
        {run.target === 'working-tree' ? 'Working tree' : `${run.base.ref} → ${run.head.ref}`}
      </h2>
      <div class="pr-hero-meta">
        <span>{run.files} file(s)</span>
        <span class="diffstat">
          <span class="add">+{run.additions}</span>
          <span class="del">-{run.deletions}</span>
        </span>
        <span>{run.turns} turn(s)</span>
        <span style="font-family:var(--font-mono);">${run.cost_usd.toFixed(4)}</span>
      </div>
    </div>
  </div>

  <div class="kpi-grid">
    {#each counts as item (item.sev)}
      <div class={`kpi-card ${item.sev}`}>
        <span class="kpi-val">{item.count}</span>
        <span class="kpi-lbl">{item.sev}</span>
      </div>
    {/each}
  </div>

  {#if run.findings.length === 0}
    <div class="empty-hero">
      <h3>Clean review</h3>
      <p>No findings were reported for this run.</p>
    </div>
  {:else}
    {#each grouped as group (group.sev)}
      <div class="sidebar-label" style="margin-top:0.35rem;">
        {group.sev} ({group.items.length})
      </div>
      {#each group.items as f (f.file + ':' + f.line + ':' + f.title)}
        <article class={`finding ${f.severity}`}>
          <div class="finding-head">
            <span style="display:flex;align-items:center;gap:0.5rem;">
              <span class={`sev-tag ${f.severity}`}>{f.severity} · {f.category}</span>
              <span class="finding-title">{f.title}</span>
            </span>
            <span class="loc">{f.file}:{f.line}</span>
          </div>
          <p style="margin:0;color:var(--text-secondary);">{f.why}</p>
          {#if f.remediation}
            <p class="remediation"><strong>Suggested refactor:</strong> {f.remediation}</p>
          {/if}
          {#if f.suggestion}
            <pre class="suggestion">{f.suggestion}</pre>
          {/if}
        </article>
      {/each}
    {/each}
  {/if}
</div>
