/**
 * Core-owned runtime/environment outbound ports: logging, repo search,
 * workspace file access, workspace resolution, and local run storage.
 */

import type { WorkspaceResolveContext } from '../architecture/imports.js';
import type { LocalRunRecord } from '../local/types.js';
import type { LogSink } from '../util/logger.js';
import type { WorkspaceDirEntry, WorkspaceFsProbe } from './workspace-fs.js';

export type { LogSink, WorkspaceDirEntry, WorkspaceFsProbe };

export interface LoggerPort {
  debug(m: string): Promise<void>;
  info(m: string): Promise<void>;
  notice(m: string): Promise<void>;
  warn(m: string): Promise<void>;
  error(m: string): Promise<void>;
  setSecret(s: string): Promise<void>;
  setOutput(k: string, v: string | number | boolean): Promise<void>;
  setFailed(m: string): Promise<void>;
}

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface GrepResult {
  matches: GrepMatch[];
  total: number;
  truncated: boolean;
}

export interface RepoSearchOptions {
  pattern: string;
  cwd: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  fixedString?: boolean;
  pathGlob?: string;
  excludePaths?: string[];
  maxResults: number;
  timeoutMs?: number;
}

export interface RepoSearchPort {
  grep(opts: RepoSearchOptions): Promise<GrepResult>;
}

export type WorkspaceResolveLoader = (
  workspaceDir?: string,
  opts?: { knownFiles?: ReadonlySet<string> },
) => WorkspaceResolveContext;

export interface WorkspaceFileReaderPort {
  readText(absPath: string): Promise<string | null>;
}

export interface RunStorePort {
  saveRun(record: LocalRunRecord): string;
  listRuns(workspace: string, opts?: { limit?: number }): LocalRunRecord[];
  getRun(workspace: string, id: string): LocalRunRecord | null;
}

export interface LocalWorkspacePort {
  repoRoot(cwd: string): string;
}
