import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';

const mocks = vi.hoisted(() => ({
  workspace: { path: '' },
  out: vi.fn(),
  status: vi.fn(),
}));

vi.mock('../output.js', () => ({
  color: (_name: string, text: string) => text,
  out: mocks.out,
  status: mocks.status,
}));

vi.mock('./shared.js', () => ({
  workspace: () => mocks.workspace.path,
}));

import { registerConfig } from './config.js';

function program(): Command {
  const command = new Command();
  command.exitOverride();
  registerConfig(command, { workspace: { repoRoot: () => mocks.workspace.path } });
  return command;
}

describe('config commands', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'vor-config-cli-'));
    mocks.workspace.path = workspace;
    mocks.out.mockReset();
    mocks.status.mockReset();
    writeFileSync(
      join(workspace, '.vor.yml'),
      'model: gpt-future\nproviders:\n  openai:\n    unsafe_reasoning_effort_override: future-1\n',
    );
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it('shows an unsafe override in resolved JSON and warns on stderr', async () => {
    await program().parseAsync(['node', 'vor', 'config', 'show', '--json']);

    const resolved = JSON.parse(String(mocks.out.mock.calls[0]![0])) as {
      providers: { openai: { unsafe_reasoning_effort_override?: string } };
    };
    expect(resolved.providers.openai.unsafe_reasoning_effort_override).toBe('future-1');
    expect(mocks.status).toHaveBeenCalledWith(
      expect.stringContaining('cannot validate provider/model compatibility or cost impact'),
    );
  });

  it('warns while validating an accepted unsafe override', async () => {
    await program().parseAsync(['node', 'vor', 'config', 'validate']);

    expect(mocks.status.mock.calls.map(([message]) => String(message))).toEqual([
      expect.stringContaining('unsafe_reasoning_effort_override="future-1"'),
      '.vor.yml is valid.',
    ]);
  });

  it('merges auto-discovered .vor/architecture.yml in config show and validates it even without .vor.yml', async () => {
    rmSync(join(workspace, '.vor.yml'), { force: true });
    mkdirSync(join(workspace, '.vor'), { recursive: true });
    writeFileSync(
      join(workspace, '.vor/architecture.yml'),
      'preset: hexagonal\nseverity: critical\n',
    );

    await program().parseAsync(['node', 'vor', 'config', 'show', '--json']);
    const shown = JSON.parse(String(mocks.out.mock.calls[0]![0])) as {
      architecture: { enabled: boolean; preset: string; severity: string };
    };
    expect(shown.architecture.enabled).toBe(true);
    expect(shown.architecture.preset).toBe('hexagonal');
    expect(shown.architecture.severity).toBe('critical');

    mocks.status.mockReset();
    await program().parseAsync(['node', 'vor', 'config', 'validate']);
    expect(mocks.status).toHaveBeenCalledWith('.vor/architecture.yml is valid.');

    // Invalid .vor/architecture.yml must fail validation even when .vor.yml is absent.
    writeFileSync(
      join(workspace, '.vor/architecture.yml'),
      'preset: hexagonal\nrules:\n  - id: bad\n    from: [domain]\n',
    );
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as () => never);
    try {
      await expect(program().parseAsync(['node', 'vor', 'config', 'validate'])).rejects.toThrow(
        'process.exit',
      );
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      exitSpy.mockRestore();
    }
  });

  it('validates references.sources local paths, duplicate IDs, zero-match globs, and context.include overlaps', async () => {
    mkdirSync(join(workspace, 'docs'), { recursive: true });
    writeFileSync(join(workspace, 'docs/std.md'), '# Std\n');
    writeFileSync(join(workspace, 'AGENTS.md'), '# Agents\n');
    writeFileSync(
      join(workspace, '.vor.yml'),
      [
        'context:',
        '  include:',
        '    - AGENTS.md',
        'references:',
        '  enabled: true',
        '  sources:',
        '    - docs/std.md',
        '    - AGENTS.md',
        '    - "docs/adr/*.md"',
      ].join('\n'),
    );

    await program().parseAsync(['node', 'vor', 'config', 'validate']);
    const messages = mocks.status.mock.calls.map(([m]) => String(m));
    expect(messages.some((m) => m.includes('overlaps with context.include'))).toBe(true);
    expect(messages.some((m) => m.includes('matched 0 files'))).toBe(true);
    expect(messages.at(-1)).toBe('.vor.yml is valid.');

    // Missing local reference file fails validation.
    writeFileSync(
      join(workspace, '.vor.yml'),
      'references:\n  enabled: true\n  sources:\n    - docs/missing.md\n',
    );
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as () => never);
    try {
      await expect(program().parseAsync(['node', 'vor', 'config', 'validate'])).rejects.toThrow(
        'process.exit',
      );

      // Duplicate explicit reference IDs also fail validation.
      writeFileSync(
        join(workspace, '.vor.yml'),
        [
          'references:',
          '  enabled: true',
          '  sources:',
          '    - id: dup',
          '      path: docs/std.md',
          '    - id: dup',
          '      url: https://example.com/a.md',
        ].join('\n'),
      );
      await expect(program().parseAsync(['node', 'vor', 'config', 'validate'])).rejects.toThrow(
        'process.exit',
      );
    } finally {
      exitSpy.mockRestore();
    }
  });
});
