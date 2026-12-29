import { describe, expect, it } from 'vitest';
import { buildProgram } from './index.js';

describe('vor CLI program', () => {
  it('registers the full command surface', () => {
    const names = buildProgram()
      .commands.map((c) => c.name())
      .sort();
    expect(names).toEqual(
      ['arch', 'config', 'dashboard', 'mcp', 'refs', 'review', 'runs', 'tui'].sort(),
    );
  });

  it('registers PR and provider options on vor tui and --repo on vor dashboard', () => {
    const program = buildProgram();
    const tuiCmd = program.commands.find((c) => c.name() === 'tui');
    expect(tuiCmd).toBeDefined();
    const tuiLongs = tuiCmd!.options.map((o) => o.long).filter(Boolean);
    expect(tuiLongs).toEqual(
      expect.arrayContaining([
        '--repo',
        '--pr',
        '--state',
        '--model',
        '--provider',
        '--ollama-host',
        '--config',
      ]),
    );

    const dashCmd = program.commands.find((c) => c.name() === 'dashboard');
    expect(dashCmd).toBeDefined();
    expect(dashCmd!.options.map((o) => o.long)).toContain('--repo');
  });

  it('registers HTTP, Tailscale, and workspace options on vor mcp', () => {
    const mcpCmd = buildProgram().commands.find((c) => c.name() === 'mcp');
    expect(mcpCmd).toBeDefined();
    const longs = mcpCmd!.options.map((o) => o.long).filter(Boolean);
    expect(longs).toEqual(
      expect.arrayContaining([
        '--transport',
        '--host',
        '--port',
        '--path',
        '--token',
        '--allow-unauthenticated',
        '--allowed-host',
        '--workspace',
        '--stateless',
      ]),
    );
  });

  it('keeps every MCP host and workspace in repeated CLI options', () => {
    const mcp = buildProgram().commands.find((cmd) => cmd.name() === 'mcp')!;
    mcp.parseOptions([
      '--allowed-host',
      'first.example',
      '--workspace',
      'first project',
      '--allowed-host=second.example',
      '--workspace=second project',
    ]);
    expect(mcp.opts()).toMatchObject({
      allowedHost: ['first.example', 'second.example'],
      workspace: ['first project', 'second project'],
      allowUnauthenticated: false,
    });
  });

  it('rejects dashboard port zero rather than advertise an unusable origin', async () => {
    await expect(
      buildProgram().parseAsync(['dashboard', '--port', '0'], { from: 'user' }),
    ).rejects.toThrow(/between 1 and 65535/);
  });

  it('exposes a version', () => {
    expect(buildProgram().version()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
