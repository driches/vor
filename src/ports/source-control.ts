/**
 * Core-owned source-control outbound ports.
 *
 * Decouples domain, application, scanners, and tools from `@octokit/rest` and
 * concrete GitHub/local-git adapters.
 */

import type { ChangedFile, PostedComment, ReviewEvent } from '../types.js';

export interface PRMetadata {
  number: number;
  title: string;
  body: string;
  author: string;
  base_sha: string;
  head_sha: string;
  base_ref: string;
  head_ref: string;
  labels: string[];
  changed_file_count: number;
  additions: number;
  deletions: number;
  draft: boolean;
}

export interface PRContext {
  metadata: PRMetadata;
  files: ChangedFile[];
  diff: string;
}

export interface PriorReviewReply {
  author: string;
  excerpt: string;
}

export interface PriorReviewThread {
  file_path: string;
  line: number | null;
  outdated: boolean;
  finding_excerpt: string;
  from_dismissable_review: boolean;
  already_dismissed: boolean;
  has_pushback: boolean;
  replies: PriorReviewReply[];
}

export interface PriorThreadsRef {
  owner: string;
  repo: string;
  pull_number: number;
}

export interface FileReadRef {
  owner: string;
  repo: string;
  path: string;
  ref: string;
}

interface FileRangeResult {
  content: string;
  total_lines: number;
  returned_range: [number, number];
}

export interface PostReviewInput {
  owner: string;
  repo: string;
  pull_number: number;
  commit_id: string;
  event: ReviewEvent;
  body: string;
  comments: PostedComment[];
}

export interface PostReviewResult {
  review_id: number;
  comment_count: number;
}

export interface RepoFileReaderPort {
  read(ref: FileReadRef): Promise<string | null>;
  readRange(ref: FileReadRef, startLine: number, endLine: number): Promise<FileRangeResult | null>;
  readBinary(ref: FileReadRef): Promise<Buffer | null>;
}

export interface RepoTreeEntry {
  path: string;
  type: 'blob' | 'tree';
  sha?: string;
  mode?: string;
}

export interface RepoTreeResult {
  entries: RepoTreeEntry[];
  truncated?: boolean;
}

export interface RepoTreePort {
  listTree(params: {
    owner: string;
    repo: string;
    ref: string;
    recursive?: boolean;
    signal?: AbortSignal;
  }): Promise<RepoTreeResult | null>;
}

export interface RemoteFileContentResult {
  content: string;
  rawBytes?: Buffer;
  sha?: string;
  size?: number;
  tooLarge?: boolean;
  etag?: string;
  lastModified?: string;
  notModified?: boolean;
}

export interface RemoteRepoContentPort {
  getTree(params: {
    owner: string;
    repo: string;
    ref: string;
    recursive?: boolean;
    signal?: AbortSignal;
  }): Promise<RepoTreeResult | null>;
  getFileContent(params: {
    owner: string;
    repo: string;
    path: string;
    ref: string;
    ifNoneMatch?: string;
    ifModifiedSince?: string;
    maxBytes?: number;
  }): Promise<RemoteFileContentResult | null>;
}

export interface SourceControlPort {
  fetchPRContext(ref: { owner: string; repo: string; pull_number: number }): Promise<PRContext>;
  readonly fileReader: RepoFileReaderPort;
  readonly repoTree: RepoTreePort;
  readonly remoteRepo: RemoteRepoContentPort;
  fetchPriorReviewThreads(ref: PriorThreadsRef): Promise<PriorReviewThread[]>;
  dismissPriorReviews(ref: PriorThreadsRef, headSha: string): Promise<number>;
  postReview(input: PostReviewInput): Promise<PostReviewResult>;
}

export interface PrDiagramCommentPort {
  upsertDiagramComment(input: {
    owner: string;
    repo: string;
    pullNumber: number;
    body: string;
  }): Promise<{ commentId: number; htmlUrl?: string; action: 'created' | 'updated' }>;
}
