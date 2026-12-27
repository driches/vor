import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, useApp, useInput } from 'ink';
import type {
  LocalWorkspaceStatus,
  OpenExternalUrlPort,
  PrDetail,
  PrListItem,
  PrReviewResult,
  PrService,
  PrStateFilter,
  ReviewLogEntry,
  WorkbenchProviderId,
} from '../ports/pr-workbench.js';
import type { LocalRunRecord } from '../local/types.js';
import type { ReviewEvent } from '../types.js';
import { FooterBar } from './components/FooterBar.js';
import { HeaderBar } from './components/HeaderBar.js';
import { LocalPane } from './components/LocalPane.js';
import { HelpModal, SubmitReviewModal, TextInputModal } from './components/Modals.js';
import { PrDetailPane } from './components/PrDetailPane.js';
import { PrListPane } from './components/PrListPane.js';
import { RunsPane } from './components/RunsPane.js';
import {
  buildWrappedAnnotatedDiffRows,
  computeDiffTextWidth,
  findWrappedDiffRowIndex,
  parseDiffLines,
} from './diff-lines.js';
import { useTerminalSize } from './hooks/useTerminalSize.js';
import {
  PR_SUB_TABS,
  clampIndex,
  clearAllFindings,
  clearAllSummaryFindings,
  doesLocalRunMatchWorkspace,
  doesPrReviewMatchDetail,
  filterPrs,
  initSummaryTriageSelection,
  initTriageSelection,
  resolveSubmissionCommitSha,
  selectAllFindings,
  selectAllSummaryFindings,
  selectedFindings,
  selectedSummaryFindings,
  toggleFindingSelection,
  toggleSummaryFindingSelection,
  type LocalSubTab,
  type PaneFocus,
  type PrSubTab,
  type TuiMode,
} from './state.js';

export interface AppProps {
  service: PrService;
  initialPr?: number;
  initialState?: PrStateFilter;
  defaultModel?: string;
  defaultProvider?: WorkbenchProviderId;
  defaultOllamaHost?: string;
  defaultConfigPath?: string;
  defaultTrustPrCode?: boolean;
  openUrl?: OpenExternalUrlPort;
  onExit?: () => void;
}

type ModalState =
  | { kind: 'none' }
  | { kind: 'help' }
  | { kind: 'submit'; event: ReviewEvent; body: string; submitting: boolean }
  | { kind: 'reply'; commentId: number; context: string; value: string; submitting: boolean }
  | { kind: 'comment'; value: string; submitting: boolean };

const STATE_CYCLE: readonly PrStateFilter[] = ['open', 'closed', 'all'];
const EVENT_CYCLE: readonly ReviewEvent[] = ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'];

type InputHandler = Parameters<typeof useInput>[0];

function useCommittedInput(handler: InputHandler): void {
  // Ink refreshes its listener in a passive effect. A key can arrive after
  // the frame is visible but before that effect, submitting stale text.
  const latest = useRef(handler);
  useLayoutEffect(() => {
    latest.current = handler;
  }, [handler]);
  useInput(useCallback<InputHandler>((input, key) => latest.current(input, key), []));
}

export function App({
  service,
  initialPr,
  initialState = 'open',
  defaultModel,
  defaultProvider,
  defaultOllamaHost,
  defaultConfigPath,
  defaultTrustPrCode = false,
  openUrl,
  onExit,
}: AppProps) {
  const { exit } = useApp();
  const { columns, rows } = useTerminalSize();
  const context = useMemo(() => service.getContext(), [service]);
  const configured = context.repo !== null && context.auth.authenticated;

  const [mode, setMode] = useState<TuiMode>(configured ? 'prs' : 'local');
  const [focus, setFocus] = useState<PaneFocus>('list');
  const [modal, setModal] = useState<ModalState>({ kind: 'none' });
  const [toast, setToast] = useState<{ text: string; tone: 'info' | 'error' | 'success' } | null>(
    null,
  );
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeReviewAbortsRef = useRef<Set<AbortController>>(new Set());
  const quitPendingRef = useRef(false);

  const showToast = useCallback((text: string, tone: 'info' | 'error' | 'success' = 'info') => {
    setToast({ text, tone });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 4000);
  }, []);

  // PR state
  const [stateFilter, setStateFilter] = useState<PrStateFilter>(initialState);
  const [prs, setPrs] = useState<PrListItem[]>([]);
  const [prsLoading, setPrsLoading] = useState(configured);
  const [prsError, setPrsError] = useState<string | null>(null);
  const [searchActive, setSearchActive] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [prListIndex, setPrListIndex] = useState(0);
  const [selectedPrNumber, setSelectedPrNumber] = useState<number | undefined>(initialPr);

  const filteredPrs = useMemo(() => filterPrs(prs, searchQuery), [prs, searchQuery]);
  const matchedFilteredIndex =
    selectedPrNumber !== undefined
      ? filteredPrs.findIndex((p) => p.number === selectedPrNumber)
      : -1;
  const activePrListIndex =
    matchedFilteredIndex >= 0 ? matchedFilteredIndex : clampIndex(prListIndex, filteredPrs.length);

  const [prSubTab, setPrSubTab] = useState<PrSubTab>('overview');
  const [prDetailCache, setPrDetailCache] = useState<Record<number, PrDetail>>({});
  const [prDetailLoading, setPrDetailLoading] = useState(false);
  const [prDetailError, setPrDetailError] = useState<string | null>(null);
  const latestDetailReqRef = useRef(0);
  const [detailScroll, setDetailScroll] = useState(0);
  const [prFileIndex, setPrFileIndex] = useState(0);
  const [threadIndex, setThreadIndex] = useState(0);
  const [findingIndex, setFindingIndex] = useState(0);

  // Per-PR Vor review state
  const [prReviews, setPrReviews] = useState<Record<number, PrReviewResult>>({});
  const [prTriage, setPrTriage] = useState<Record<number, Record<string, boolean>>>({});
  const [prSummaryTriage, setPrSummaryTriage] = useState<Record<number, Record<string, boolean>>>(
    {},
  );
  const [trustPrCode, setTrustPrCode] = useState(defaultTrustPrCode);
  const [prReviewRunning, setPrReviewRunning] = useState<number | null>(null);
  const [prReviewLogs, setPrReviewLogs] = useState<ReviewLogEntry[]>([]);

  // Local workspace state
  const [localStatus, setLocalStatus] = useState<LocalWorkspaceStatus | null>(null);
  const [localSubTab, setLocalSubTab] = useState<LocalSubTab>('diff');
  const [localFileIndex, setLocalFileIndex] = useState(0);
  const [localScroll, setLocalScroll] = useState(0);
  const [localReviewRunning, setLocalReviewRunning] = useState(false);
  const [localReviewLogs, setLocalReviewLogs] = useState<ReviewLogEntry[]>([]);
  const [localLastRun, setLocalLastRun] = useState<LocalRunRecord | null>(null);

  // Runs history state
  const [runs, setRuns] = useState<LocalRunRecord[]>([]);
  const [runIndex, setRunIndex] = useState(0);
  const [runScroll, setRunScroll] = useState(0);

  const loadPrs = useCallback(
    async (state: PrStateFilter) => {
      if (!configured) return;
      setPrsLoading(true);
      setPrsError(null);
      try {
        const list = await service.listPullRequests({ state, limit: 50 });
        setPrs(list);
        // Only default-select the first PR when nothing is selected yet; keep
        // explicit --pr or user selections intact and avoid refetching on
        // selection changes. addressing #5062492450, #5062932242 (Codex review).
        setSelectedPrNumber((prev) => (prev !== undefined ? prev : list[0]?.number));
      } catch (err) {
        setPrsError((err as Error).message);
      } finally {
        setPrsLoading(false);
      }
    },
    [configured, service],
  );

  const loadPrDetail = useCallback(
    async (pullNumber: number, force = false) => {
      if (!configured) return;
      const reqId = ++latestDetailReqRef.current;
      // Clear stale error/loading state and invalidate in-flight requests even
      // when serving a cached PR so a prior PR's failure never hides cached
      // details. addressing #5063055088 (Codex review).
      if (!force && prDetailCache[pullNumber]) {
        setPrDetailError(null);
        setPrDetailLoading(false);
        return;
      }
      setPrDetailLoading(true);
      setPrDetailError(null);
      try {
        const detail = await service.getPullRequestDetail(pullNumber);
        setPrDetailCache((prev) => ({ ...prev, [pullNumber]: detail }));
      } catch (err) {
        if (reqId === latestDetailReqRef.current) {
          setPrDetailError((err as Error).message);
        }
      } finally {
        if (reqId === latestDetailReqRef.current) {
          setPrDetailLoading(false);
        }
      }
    },
    [configured, prDetailCache, service],
  );

  const loadLocal = useCallback(() => {
    try {
      const nextStatus = service.getLocalWorkspaceStatus();
      setLocalStatus(nextStatus);
      setLocalLastRun((prev) => (doesLocalRunMatchWorkspace(prev, nextStatus) ? prev : null));
    } catch (err) {
      showToast((err as Error).message, 'error');
    }
  }, [service, showToast]);

  const loadRuns = useCallback(() => {
    try {
      const list = service.listLocalRuns(50);
      setRuns(list);
      setRunIndex((prev) => clampIndex(prev, list.length));
    } catch (err) {
      showToast((err as Error).message, 'error');
    }
  }, [service, showToast]);

  useEffect(() => {
    void loadPrs(stateFilter);
  }, [loadPrs, stateFilter]);

  useEffect(() => {
    loadRuns();
  }, [loadRuns]);

  useEffect(() => {
    if (mode === 'local' && !localStatus) {
      const timer = setTimeout(() => loadLocal(), 0);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [loadLocal, localStatus, mode]);

  const activePrNumber = selectedPrNumber;
  useEffect(() => {
    if (mode === 'prs' && configured && activePrNumber !== undefined) {
      void loadPrDetail(activePrNumber);
    }
  }, [activePrNumber, configured, loadPrDetail, mode]);

  const activePrDetail =
    activePrNumber !== undefined ? (prDetailCache[activePrNumber] ?? null) : null;
  const activeReviewResult =
    activePrNumber !== undefined ? (prReviews[activePrNumber] ?? null) : null;
  const activeTriage = activePrNumber !== undefined ? (prTriage[activePrNumber] ?? {}) : {};
  const activeSummaryTriage =
    activePrNumber !== undefined ? (prSummaryTriage[activePrNumber] ?? {}) : {};

  const triggerPrReview = useCallback(async () => {
    if (!activePrNumber || prReviewRunning !== null) return;
    const controller = new AbortController();
    activeReviewAbortsRef.current.add(controller);
    setPrSubTab('review');
    setFocus('detail');
    setPrReviewRunning(activePrNumber);
    setPrReviewLogs([]);
    try {
      const result = await service.runPrReview(activePrNumber, {
        ...(defaultModel !== undefined ? { model: defaultModel } : {}),
        ...(defaultProvider !== undefined ? { provider: defaultProvider } : {}),
        ...(defaultOllamaHost !== undefined ? { ollamaHost: defaultOllamaHost } : {}),
        ...(defaultConfigPath !== undefined ? { configPath: defaultConfigPath } : {}),
        trustPrCode,
        signal: controller.signal,
        onLog: (entry) => setPrReviewLogs((prev) => [...prev.slice(-199), entry]),
      });
      if (controller.signal.aborted || quitPendingRef.current) return;
      setPrReviews((prev) => ({ ...prev, [activePrNumber]: result }));
      setPrTriage((prev) => ({
        ...prev,
        [activePrNumber]: initTriageSelection(result.findings),
      }));
      setPrSummaryTriage((prev) => ({
        ...prev,
        [activePrNumber]: initSummaryTriageSelection(result.summaryFindings ?? []),
      }));
      setFindingIndex(0);
      if (
        activePrDetail &&
        (result.headSha !== activePrDetail.headSha ||
          (result.baseSha && result.baseSha !== activePrDetail.baseSha))
      ) {
        // Refresh PR detail when head or base moved between initial load and review.
        // addressing #5062179370, #5068466434 (Codex review).
        void loadPrDetail(activePrNumber, true);
      }
      const totalFindings = result.findings.length + (result.summaryFindings?.length ?? 0);
      showToast(
        `Review finished: ${totalFindings} finding(s), $${result.costUsd.toFixed(4)}`,
        'success',
      );
    } catch (err) {
      if (!controller.signal.aborted && !quitPendingRef.current) {
        showToast((err as Error).message, 'error');
      }
    } finally {
      activeReviewAbortsRef.current.delete(controller);
      setPrReviewRunning(null);
      if (quitPendingRef.current && activeReviewAbortsRef.current.size === 0) {
        if (toastTimer.current) clearTimeout(toastTimer.current);
        onExit?.();
        exit();
      }
    }
  }, [
    activePrDetail,
    activePrNumber,
    defaultConfigPath,
    defaultModel,
    defaultOllamaHost,
    defaultProvider,
    exit,
    loadPrDetail,
    onExit,
    prReviewRunning,
    service,
    showToast,
    trustPrCode,
  ]);

  const triggerLocalReview = useCallback(async () => {
    if (localReviewRunning) return;
    const controller = new AbortController();
    activeReviewAbortsRef.current.add(controller);
    setLocalSubTab('review');
    setFocus('detail');
    setLocalReviewRunning(true);
    setLocalReviewLogs([]);
    try {
      const rec = await service.runLocalWorkspaceReview({
        target: 'auto',
        ...(defaultModel !== undefined ? { model: defaultModel } : {}),
        ...(defaultProvider !== undefined ? { provider: defaultProvider } : {}),
        ...(defaultOllamaHost !== undefined ? { ollamaHost: defaultOllamaHost } : {}),
        save: true,
        signal: controller.signal,
        onLog: (entry) => setLocalReviewLogs((prev) => [...prev.slice(-199), entry]),
      });
      if (controller.signal.aborted || quitPendingRef.current) return;
      try {
        setLocalStatus(service.getLocalWorkspaceStatus());
      } catch {
        /* keep previous status if git status refresh fails */
      }
      setLocalLastRun(rec);
      loadRuns();
      showToast(`Local review finished: ${rec.result.kept_comments.length} finding(s)`, 'success');
    } catch (err) {
      if (!controller.signal.aborted && !quitPendingRef.current) {
        showToast((err as Error).message, 'error');
      }
    } finally {
      activeReviewAbortsRef.current.delete(controller);
      setLocalReviewRunning(false);
      if (quitPendingRef.current && activeReviewAbortsRef.current.size === 0) {
        if (toastTimer.current) clearTimeout(toastTimer.current);
        onExit?.();
        exit();
      }
    }
  }, [
    defaultModel,
    defaultOllamaHost,
    defaultProvider,
    exit,
    loadRuns,
    localReviewRunning,
    onExit,
    service,
    showToast,
  ]);

  const doQuit = useCallback(() => {
    // Track all active review controllers (PR + Local) and wait for every one
    // to settle before exiting so background work never outlives the dashboard.
    // addressing #5063266788, #5063311289 (Codex review).
    if (activeReviewAbortsRef.current.size > 0 || prReviewRunning !== null || localReviewRunning) {
      quitPendingRef.current = true;
      for (const controller of activeReviewAbortsRef.current) {
        controller.abort();
      }
      showToast('Canceling active review(s) before exit…', 'info');
      return;
    }
    if (toastTimer.current) clearTimeout(toastTimer.current);
    onExit?.();
    exit();
  }, [exit, localReviewRunning, onExit, prReviewRunning, showToast]);

  const submitReview = useCallback(async () => {
    if (modal.kind !== 'submit' || !activePrDetail || modal.submitting) return;
    const chosen = activeReviewResult
      ? selectedFindings(activeReviewResult.findings, activeTriage)
      : [];
    const chosenSummary = activeReviewResult
      ? selectedSummaryFindings(activeReviewResult.summaryFindings ?? [], activeSummaryTriage)
      : [];
    // Anchor inline findings to the commit SHA that was actually reviewed.
    // addressing #5062179370 (Codex review).
    const { commitId } = resolveSubmissionCommitSha(
      activePrDetail.headSha,
      activeReviewResult?.headSha ?? null,
    );
    setModal({ ...modal, submitting: true });
    try {
      const res = await service.submitPrReview({
        pullNumber: activePrDetail.number,
        commitId,
        event: modal.event,
        body: modal.body,
        comments: chosen,
        ...(chosenSummary.length > 0 ? { summaryFindings: chosenSummary } : {}),
      });
      setModal({ kind: 'none' });
      const summaryNote = chosenSummary.length > 0 ? `, ${chosenSummary.length} summary-only` : '';
      showToast(
        `Submitted ${modal.event} review (#${res.reviewId}, ${res.commentCount} inline${summaryNote})`,
        'success',
      );
      await loadPrDetail(activePrDetail.number, true);
    } catch (err) {
      setModal({ ...modal, submitting: false });
      showToast((err as Error).message, 'error');
    }
  }, [
    activePrDetail,
    activeReviewResult,
    activeSummaryTriage,
    activeTriage,
    loadPrDetail,
    modal,
    service,
    showToast,
  ]);

  const submitReply = useCallback(async () => {
    if (modal.kind !== 'reply' || !activePrDetail || modal.submitting) return;
    if (!modal.value.trim()) {
      showToast('Reply cannot be empty.', 'error');
      return;
    }
    setModal({ ...modal, submitting: true });
    try {
      await service.replyToReviewThread({
        pullNumber: activePrDetail.number,
        commentId: modal.commentId,
        body: modal.value,
      });
      setModal({ kind: 'none' });
      showToast('Reply posted.', 'success');
      await loadPrDetail(activePrDetail.number, true);
    } catch (err) {
      setModal({ ...modal, submitting: false });
      showToast((err as Error).message, 'error');
    }
  }, [activePrDetail, loadPrDetail, modal, service, showToast]);

  const submitComment = useCallback(async () => {
    if (modal.kind !== 'comment' || !activePrDetail || modal.submitting) return;
    if (!modal.value.trim()) {
      showToast('Comment cannot be empty.', 'error');
      return;
    }
    setModal({ ...modal, submitting: true });
    try {
      await service.postIssueComment({
        pullNumber: activePrDetail.number,
        body: modal.value,
      });
      setModal({ kind: 'none' });
      showToast('Comment posted.', 'success');
      await loadPrDetail(activePrDetail.number, true);
    } catch (err) {
      setModal({ ...modal, submitting: false });
      showToast((err as Error).message, 'error');
    }
  }, [activePrDetail, loadPrDetail, modal, service, showToast]);

  useCommittedInput((input, key) => {
    if (key.ctrl && input === 'c') {
      doQuit();
      return;
    }

    // Active modal captures input first.
    if (modal.kind === 'help') {
      if (key.escape || input === '?' || input === 'q') {
        setModal({ kind: 'none' });
      }
      return;
    }

    if (modal.kind === 'submit') {
      if (key.escape) {
        setModal({ kind: 'none' });
        return;
      }
      if (key.ctrl && input === 's') {
        void submitReview();
        return;
      }
      if (key.tab || key.leftArrow || key.rightArrow) {
        // Use Tab or arrows for event selection so digits `1`/`2`/`3` type
        // normally into the review summary body. addressing #5062752433 (Codex review).
        setModal((prev) => {
          if (prev.kind !== 'submit') return prev;
          const idx = EVENT_CYCLE.indexOf(prev.event);
          const next = key.leftArrow
            ? EVENT_CYCLE[(idx - 1 + EVENT_CYCLE.length) % EVENT_CYCLE.length]!
            : EVENT_CYCLE[(idx + 1) % EVENT_CYCLE.length]!;
          return { ...prev, event: next };
        });
        return;
      }
      if (key.backspace || key.delete) {
        setModal((prev) =>
          prev.kind === 'submit' ? { ...prev, body: prev.body.slice(0, -1) } : prev,
        );
        return;
      }
      if (key.return) {
        setModal((prev) => (prev.kind === 'submit' ? { ...prev, body: `${prev.body}\n` } : prev));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setModal((prev) =>
          prev.kind === 'submit' ? { ...prev, body: `${prev.body}${input}` } : prev,
        );
      }
      return;
    }

    if (modal.kind === 'reply' || modal.kind === 'comment') {
      if (key.escape) {
        setModal({ kind: 'none' });
        return;
      }
      if (key.return || (key.ctrl && input === 's')) {
        void (modal.kind === 'reply' ? submitReply() : submitComment());
        return;
      }
      if (key.backspace || key.delete) {
        setModal((prev) =>
          prev.kind === 'reply' || prev.kind === 'comment'
            ? { ...prev, value: prev.value.slice(0, -1) }
            : prev,
        );
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setModal((prev) =>
          prev.kind === 'reply' || prev.kind === 'comment'
            ? { ...prev, value: `${prev.value}${input}` }
            : prev,
        );
      }
      return;
    }

    // Active PR search bar input
    if (searchActive) {
      if (key.escape || key.return) {
        setSearchActive(false);
        return;
      }
      if (key.backspace || key.delete) {
        setSearchQuery((q) => q.slice(0, -1));
        setPrListIndex(0);
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setSearchQuery((q) => `${q}${input}`);
        setPrListIndex(0);
      }
      return;
    }

    // Global shortcuts
    if (input === 'q') {
      doQuit();
      return;
    }
    if (input === '?') {
      setModal({ kind: 'help' });
      return;
    }
    if (input === '1') {
      setMode('prs');
      return;
    }
    if (input === '2') {
      setMode('local');
      loadLocal();
      return;
    }
    if (input === '3') {
      setMode('runs');
      loadRuns();
      return;
    }

    // Pane focus
    if (input === 'h' || key.leftArrow) {
      setFocus('list');
      return;
    }
    if (input === 'l' || key.rightArrow) {
      setFocus('detail');
      return;
    }

    const pageStep = Math.max(4, Math.floor((rows - 8) / 2));

    // Mode-specific navigation
    if (mode === 'prs') {
      if (input === 's') {
        const next = STATE_CYCLE[(STATE_CYCLE.indexOf(stateFilter) + 1) % STATE_CYCLE.length]!;
        setStateFilter(next);
        return;
      }
      if (input === '/') {
        setSearchActive(true);
        return;
      }
      if (input === 'g') {
        void loadPrs(stateFilter);
        if (activePrNumber !== undefined) void loadPrDetail(activePrNumber, true);
        return;
      }
      if (input === 'O' && activePrDetail?.htmlUrl) {
        openUrl?.(activePrDetail.htmlUrl);
        showToast(`Opening ${activePrDetail.htmlUrl}`, 'info');
        return;
      }
      if (input === 'o') {
        setPrSubTab('overview');
        setDetailScroll(0);
        setFocus('detail');
        return;
      }
      if (input === 'f') {
        setPrSubTab('diff');
        setDetailScroll(0);
        setFocus('detail');
        return;
      }
      if (input === 't') {
        setPrSubTab('threads');
        setDetailScroll(0);
        setFocus('detail');
        return;
      }
      if (input === 'v') {
        setPrSubTab('review');
        setDetailScroll(0);
        setFocus('detail');
        return;
      }
      if (input === '[' || input === ']') {
        const idx = PR_SUB_TABS.indexOf(prSubTab);
        const next =
          input === ']'
            ? PR_SUB_TABS[(idx + 1) % PR_SUB_TABS.length]!
            : PR_SUB_TABS[(idx - 1 + PR_SUB_TABS.length) % PR_SUB_TABS.length]!;
        setPrSubTab(next);
        setDetailScroll(0);
        return;
      }
      if (input === 'R') {
        void triggerPrReview();
        return;
      }
      if (input === 'T') {
        setTrustPrCode((prev) => {
          const next = !prev;
          showToast(
            next
              ? 'PR checkout trust ENABLED (local linters will run on fetched PR code).'
              : 'PR checkout trust DISABLED (safe mode; local linters skipped).',
            next ? 'info' : 'success',
          );
          return next;
        });
        return;
      }
      if (input === 'S' && activePrDetail) {
        setModal({ kind: 'submit', event: 'COMMENT', body: '', submitting: false });
        return;
      }
      if (input === 'C' && activePrDetail) {
        setModal({ kind: 'comment', value: '', submitting: false });
        return;
      }
      if (input === 'c' && activePrDetail && prSubTab === 'threads') {
        const thread =
          activePrDetail.threads[clampIndex(threadIndex, activePrDetail.threads.length)];
        const root = thread?.comments[0];
        if (root) {
          setModal({
            kind: 'reply',
            commentId: root.id,
            context: `${thread.path}:${thread.line ?? '?'} — @${root.author}`,
            value: '',
            submitting: false,
          });
        }
        return;
      }

      if (focus === 'list') {
        if (input === 'j' || key.downArrow) {
          const nextIdx = clampIndex(activePrListIndex + 1, filteredPrs.length);
          setPrListIndex(nextIdx);
          if (filteredPrs[nextIdx]) setSelectedPrNumber(filteredPrs[nextIdx]!.number);
          setPrFileIndex(0);
          setThreadIndex(0);
          setFindingIndex(0);
          setDetailScroll(0);
        } else if (input === 'k' || key.upArrow) {
          const nextIdx = clampIndex(activePrListIndex - 1, filteredPrs.length);
          setPrListIndex(nextIdx);
          if (filteredPrs[nextIdx]) setSelectedPrNumber(filteredPrs[nextIdx]!.number);
          setPrFileIndex(0);
          setThreadIndex(0);
          setFindingIndex(0);
          setDetailScroll(0);
        } else if (key.return) {
          const target = filteredPrs[activePrListIndex];
          if (target) setSelectedPrNumber(target.number);
          setFocus('detail');
        }
        return;
      }

      // Detail pane controls
      if (prSubTab === 'diff') {
        const filesCount = activePrDetail?.files.length ?? 0;
        if (input === 'n') {
          setPrFileIndex((i) => clampIndex(i + 1, filesCount));
          setDetailScroll(0);
        } else if (input === 'p') {
          setPrFileIndex((i) => clampIndex(i - 1, filesCount));
          setDetailScroll(0);
        } else if (input === 'j' || key.downArrow) {
          setDetailScroll((s) => s + 1);
        } else if (input === 'k' || key.upArrow) {
          setDetailScroll((s) => Math.max(0, s - 1));
        } else if (key.pageDown) {
          setDetailScroll((s) => s + pageStep);
        } else if (key.pageUp) {
          setDetailScroll((s) => Math.max(0, s - pageStep));
        }
        return;
      }

      if (prSubTab === 'overview') {
        if (input === 'j' || key.downArrow) setDetailScroll((s) => s + 1);
        else if (input === 'k' || key.upArrow) setDetailScroll((s) => Math.max(0, s - 1));
        else if (key.pageDown) setDetailScroll((s) => s + pageStep);
        else if (key.pageUp) setDetailScroll((s) => Math.max(0, s - pageStep));
        return;
      }

      if (prSubTab === 'threads') {
        const count = activePrDetail?.threads.length ?? 0;
        if (input === 'j' || key.downArrow) {
          setThreadIndex((i) => clampIndex(i + 1, count));
          setDetailScroll(0);
        } else if (input === 'k' || key.upArrow) {
          setThreadIndex((i) => clampIndex(i - 1, count));
          setDetailScroll(0);
        } else if (input === 'n' || input === 'J') {
          setDetailScroll((s) => s + 1);
        } else if (input === 'p' || input === 'K') {
          setDetailScroll((s) => Math.max(0, s - 1));
        } else if (key.pageDown) {
          setDetailScroll((s) => s + 3);
        } else if (key.pageUp) {
          setDetailScroll((s) => Math.max(0, s - 3));
        }
        return;
      }

      if (prSubTab === 'review' && activeReviewResult && activePrNumber !== undefined) {
        const findings = activeReviewResult.findings;
        const summaryFindings = activeReviewResult.summaryFindings ?? [];
        const totalItems = findings.length + summaryFindings.length;
        if (input === 'j' || key.downArrow) {
          setFindingIndex((i) => clampIndex(i + 1, totalItems));
          setDetailScroll(0);
        } else if (input === 'k' || key.upArrow) {
          setFindingIndex((i) => clampIndex(i - 1, totalItems));
          setDetailScroll(0);
        } else if (input === 'n' || input === 'J') {
          setDetailScroll((s) => s + 1);
        } else if (input === 'p' || input === 'K') {
          setDetailScroll((s) => Math.max(0, s - 1));
        } else if (key.pageDown) {
          setDetailScroll((s) => s + 3);
        } else if (key.pageUp) {
          setDetailScroll((s) => Math.max(0, s - 3));
        } else if (input === ' ') {
          const safeIdx = clampIndex(findingIndex, totalItems);
          if (safeIdx < findings.length) {
            const f = findings[safeIdx];
            if (f) {
              setPrTriage((prev) => ({
                ...prev,
                [activePrNumber]: toggleFindingSelection(prev[activePrNumber] ?? {}, f, safeIdx),
              }));
            }
          } else {
            const sumIdx = safeIdx - findings.length;
            const sf = summaryFindings[sumIdx];
            if (sf) {
              setPrSummaryTriage((prev) => ({
                ...prev,
                [activePrNumber]: toggleSummaryFindingSelection(
                  prev[activePrNumber] ?? {},
                  sf,
                  sumIdx,
                ),
              }));
            }
          }
        } else if (input === 'a') {
          setPrTriage((prev) => ({ ...prev, [activePrNumber]: selectAllFindings(findings) }));
          setPrSummaryTriage((prev) => ({
            ...prev,
            [activePrNumber]: selectAllSummaryFindings(summaryFindings),
          }));
        } else if (input === 'x') {
          setPrTriage((prev) => ({ ...prev, [activePrNumber]: clearAllFindings(findings) }));
          setPrSummaryTriage((prev) => ({
            ...prev,
            [activePrNumber]: clearAllSummaryFindings(summaryFindings),
          }));
        } else if (input === 'd' && activePrDetail) {
          const safeIdx = clampIndex(findingIndex, totalItems);
          if (safeIdx >= findings.length) {
            showToast('Summary-only finding has no inline diff line.', 'info');
            return;
          }
          const f = findings[safeIdx];
          if (f) {
            const targetFileIdx = activePrDetail.files.findIndex(
              (file) => file.path === f.file_path,
            );
            if (targetFileIdx >= 0) {
              const targetFile = activePrDetail.files[targetFileIdx]!;
              setPrFileIndex(targetFileIdx);
              const parsedLines = parseDiffLines(targetFile.patch);
              const fileFindings = doesPrReviewMatchDetail(activeReviewResult, activePrDetail)
                ? findings.filter((item) => item.file_path === targetFile.path)
                : [];
              const fileThreads = activePrDetail.threads.filter(
                (t) => t.path === targetFile.path && t.line !== null,
              );
              const sidebarWidthForJump = Math.max(28, Math.min(44, Math.floor(columns * 0.32)));
              const detailWidthForJump = Math.max(32, columns - sidebarWidthForJump);
              const maxTextWidth = computeDiffTextWidth(Math.max(20, detailWidthForJump - 4));
              const rowIdx = findWrappedDiffRowIndex(
                buildWrappedAnnotatedDiffRows(parsedLines, fileFindings, fileThreads, maxTextWidth),
                f.line,
                f.side,
              );
              setDetailScroll(rowIdx >= 0 ? Math.max(0, rowIdx - 3) : 0);
              setPrSubTab('diff');
            } else {
              showToast(`File ${f.file_path} not found in PR diff.`, 'error');
            }
          }
        }
      }
      return;
    }

    if (mode === 'local') {
      const filesCount = localStatus?.files.length ?? 0;
      if (input === 'g') {
        loadLocal();
        return;
      }
      if (input === 'R') {
        void triggerLocalReview();
        return;
      }
      if (input === 'f') {
        setLocalSubTab('diff');
        setFocus('detail');
        return;
      }
      if (input === 'v') {
        setLocalSubTab('review');
        setFocus('detail');
        return;
      }
      if (focus === 'list') {
        if (input === 'j' || key.downArrow) {
          setLocalFileIndex((i) => clampIndex(i + 1, filesCount));
          setLocalScroll(0);
        } else if (input === 'k' || key.upArrow) {
          setLocalFileIndex((i) => clampIndex(i - 1, filesCount));
          setLocalScroll(0);
        } else if (key.return) {
          setFocus('detail');
        }
      } else {
        if (input === 'n') {
          setLocalFileIndex((i) => clampIndex(i + 1, filesCount));
          setLocalScroll(0);
        } else if (input === 'p') {
          setLocalFileIndex((i) => clampIndex(i - 1, filesCount));
          setLocalScroll(0);
        } else if (input === 'j' || key.downArrow) {
          setLocalScroll((s) => s + 1);
        } else if (input === 'k' || key.upArrow) {
          setLocalScroll((s) => Math.max(0, s - 1));
        } else if (key.pageDown) {
          setLocalScroll((s) => s + pageStep);
        } else if (key.pageUp) {
          setLocalScroll((s) => Math.max(0, s - pageStep));
        }
      }
      return;
    }

    if (mode === 'runs') {
      if (input === 'g') {
        loadRuns();
        return;
      }
      if (focus === 'list') {
        if (input === 'j' || key.downArrow) {
          setRunIndex((i) => clampIndex(i + 1, runs.length));
          setRunScroll(0);
        } else if (input === 'k' || key.upArrow) {
          setRunIndex((i) => clampIndex(i - 1, runs.length));
          setRunScroll(0);
        } else if (key.return) {
          setFocus('detail');
        }
      } else {
        if (input === 'j' || key.downArrow) setRunScroll((s) => s + 1);
        else if (input === 'k' || key.upArrow) setRunScroll((s) => Math.max(0, s - 1));
        else if (key.pageDown) setRunScroll((s) => s + pageStep);
        else if (key.pageUp) setRunScroll((s) => Math.max(0, s - pageStep));
      }
    }
  });

  const bodyHeight = Math.max(8, rows - 4);
  const sidebarWidth = Math.max(28, Math.min(44, Math.floor(columns * 0.32)));
  const detailWidth = Math.max(32, columns - sidebarWidth);
  const repoLabel = context.repo ? `${context.repo.owner}/${context.repo.repo}` : null;
  const busyLabel =
    prReviewRunning !== null
      ? `reviewing #${prReviewRunning}`
      : localReviewRunning
        ? 'reviewing local'
        : null;

  const hints =
    mode === 'prs'
      ? '1/2/3:mode  h/l:pane  j/k:nav  o/f/t/v:tab  R:review  S:submit  c:reply  C:comment  ?:help  q:quit'
      : mode === 'local'
        ? '1/2/3:mode  h/l:pane  j/k:nav  f/v:tab  R:review  g:refresh  ?:help  q:quit'
        : '1/2/3:mode  h/l:pane  j/k:nav  g:refresh  ?:help  q:quit';

  return (
    <Box width={columns} height={rows} flexDirection="column">
      <HeaderBar
        mode={mode}
        repoLabel={repoLabel}
        authenticated={context.auth.authenticated}
        authSource={context.auth.source}
        busyLabel={busyLabel}
      />

      {modal.kind !== 'none' ? (
        <Box
          width={columns}
          height={bodyHeight}
          justifyContent="center"
          alignItems="center"
          flexDirection="column"
        >
          {modal.kind === 'help' ? (
            <HelpModal width={columns} />
          ) : modal.kind === 'submit' && activePrDetail ? (
            (() => {
              const chosen = activeReviewResult
                ? selectedFindings(activeReviewResult.findings, activeTriage)
                : [];
              const chosenSummary = activeReviewResult
                ? selectedSummaryFindings(
                    activeReviewResult.summaryFindings ?? [],
                    activeSummaryTriage,
                  )
                : [];
              const { commitId, shaMismatch } = resolveSubmissionCommitSha(
                activePrDetail.headSha,
                activeReviewResult?.headSha ?? null,
              );
              const baseMismatch = Boolean(
                activeReviewResult?.baseSha &&
                activeReviewResult.baseSha !== activePrDetail.baseSha,
              );
              const warning = shaMismatch
                ? `Reviewed ${commitId.slice(0, 7)} (displayed detail is ${activePrDetail.headSha.slice(0, 7)}). Anchoring to ${commitId.slice(0, 7)}.`
                : baseMismatch
                  ? `Base changed from ${activeReviewResult!.baseSha!.slice(0, 7)} to ${activePrDetail.baseSha.slice(0, 7)} — re-run review before submitting.`
                  : undefined;
              return (
                <SubmitReviewModal
                  prNumber={activePrDetail.number}
                  event={modal.event}
                  body={modal.body}
                  selectedCount={chosen.length}
                  selectedSummaryCount={chosenSummary.length}
                  submitting={modal.submitting}
                  width={columns}
                  {...(warning ? { shaWarning: warning } : {})}
                />
              );
            })()
          ) : modal.kind === 'reply' ? (
            <TextInputModal
              title="Reply to Review Thread"
              context={modal.context}
              value={modal.value}
              submitting={modal.submitting}
              width={columns}
            />
          ) : modal.kind === 'comment' && activePrDetail ? (
            <TextInputModal
              title={`Post Comment on PR #${activePrDetail.number}`}
              context={`${activePrDetail.owner}/${activePrDetail.repo}#${activePrDetail.number}`}
              value={modal.value}
              submitting={modal.submitting}
              width={columns}
            />
          ) : null}
        </Box>
      ) : mode === 'prs' ? (
        <Box width={columns} height={bodyHeight}>
          <PrListPane
            prs={filteredPrs}
            selectedIndex={activePrListIndex}
            width={sidebarWidth}
            height={bodyHeight}
            focused={focus === 'list'}
            loading={prsLoading}
            stateFilter={stateFilter}
            searchQuery={searchQuery}
            searchActive={searchActive}
            configured={configured}
            error={prsError}
          />
          <PrDetailPane
            pr={activePrDetail}
            loading={prDetailLoading}
            error={prDetailError}
            focused={focus === 'detail'}
            width={detailWidth}
            height={bodyHeight}
            subTab={prSubTab}
            scrollOffset={detailScroll}
            fileIndex={prFileIndex}
            threadIndex={threadIndex}
            findingIndex={findingIndex}
            reviewRunning={prReviewRunning !== null && prReviewRunning === activePrNumber}
            reviewLogs={prReviewLogs}
            reviewResult={activeReviewResult}
            triageSelection={activeTriage}
            summaryTriageSelection={activeSummaryTriage}
            trustPrCode={trustPrCode}
          />
        </Box>
      ) : mode === 'local' ? (
        <LocalPane
          status={localStatus}
          focus={focus}
          subTab={localSubTab}
          fileIndex={localFileIndex}
          scrollOffset={localScroll}
          reviewRunning={localReviewRunning}
          reviewLogs={localReviewLogs}
          lastRun={localLastRun}
          width={columns}
          height={bodyHeight}
        />
      ) : (
        <RunsPane
          runs={runs}
          selectedIndex={runIndex}
          scrollOffset={runScroll}
          focus={focus}
          width={columns}
          height={bodyHeight}
        />
      )}

      <FooterBar hints={hints} toast={toast} />
    </Box>
  );
}
