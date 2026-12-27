import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createActionOrchestratorPorts } from './action.js';

describe('createActionOrchestratorPorts workspaceFiles', () => {
  it('returns null for ENOENT and rethrows non-ENOENT filesystem errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-action-ports-'));
    try {
      const ports = createActionOrchestratorPorts({
        owner: 'acme',
        repo: 'app',
        pull_number: 1,
        anthropic_api_key: '',
        openai_api_key: '',
        github_token: 'ghp_test',
        config_path: '.vor.yml',
        dry_run: true,
        workspace_dir: dir,
      });

      const missing = await ports.workspaceFiles.readText(join(dir, 'does-not-exist.yml'));
      expect(missing).toBeNull();

      await expect(ports.workspaceFiles.readText(dir)).rejects.toMatchObject({ code: 'EISDIR' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
