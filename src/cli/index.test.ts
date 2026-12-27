import { describe, expect, it } from 'vitest';
import { buildProgram } from './index.js';

describe('vor CLI program', () => {
  it('registers the full command surface', () => {
    const names = buildProgram()
      .commands.map((c) => c.name())
      .sort();
    expect(names).toEqual(['arch', 'config', 'dashboard', 'mcp', 'refs', 'review', 'runs'].sort());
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

  it('rejects dashboard port zero rather than advertise an unusable origin', async () => {
    await expect(
      buildProgram().parseAsync(['dashboard', '--port', '0'], { from: 'user' }),
    ).rejects.toThrow(/between 1 and 65535/);
  });

  it('exposes a version', () => {
    expect(buildProgram().version()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
