/**
 * Local git-backed `SourceControlPort` adapter.
 *
 * Wraps `buildLocalOctokit` behind `createOctokitSourceControl` so local review
 * execution speaks the core `SourceControlPort` vocabulary with zero Octokit
 * leakage outside `adapters_out`.
 */

import { createOctokitSourceControl } from '../github/source-control-adapter.js';
import type { SourceControlPort } from '../ports/source-control.js';
import { buildLocalOctokit, type FakeOctokitOptions } from './git-octokit.js';

export function createLocalSourceControl(opts: FakeOctokitOptions): SourceControlPort {
  return createOctokitSourceControl(buildLocalOctokit(opts));
}
