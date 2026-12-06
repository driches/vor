import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { resolveArchitectureSpec } from './presets.js';
import { renderArchitecturePreflightSummary, renderArchitecturePrompt } from './prompt.js';

describe('renderArchitecturePrompt', () => {
  it('returns null when disabled or llm_enforcement is false', () => {
    expect(
      renderArchitecturePrompt(resolveArchitectureSpec(DEFAULT_CONFIG.architecture)),
    ).toBeNull();
    expect(
      renderArchitecturePrompt(
        resolveArchitectureSpec({
          ...DEFAULT_CONFIG.architecture,
          enabled: true,
          llm_enforcement: false,
        }),
      ),
    ).toBeNull();
  });

  it('renders layers, parallel-scanner guidance, and principles when enabled', () => {
    const rendered = renderArchitecturePrompt(
      resolveArchitectureSpec({
        ...DEFAULT_CONFIG.architecture,
        enabled: true,
        preset: 'ddd',
        root: 'src',
        principles: ['Order aggregates must emit OrderPlaced events.'],
      }),
    );
    expect(rendered).toContain('### Software architecture standards');
    expect(rendered).toContain('**ddd**');
    expect(rendered).toContain('scoped under `src`');
    expect(rendered).toContain('deterministic architecture scanner runs in parallel');
    expect(rendered).toContain('Bounded contexts / modules');
    expect(rendered).toContain('Order aggregates must emit OrderPlaced events.');
    expect(rendered).toContain('category: "architecture"');
  });

  it('omits parallel-scanner note when deterministic_enforcement is false', () => {
    const rendered = renderArchitecturePrompt(
      resolveArchitectureSpec({
        ...DEFAULT_CONFIG.architecture,
        enabled: true,
        preset: 'hexagonal',
        deterministic_enforcement: false,
      }),
    );
    expect(rendered).not.toContain('deterministic architecture scanner runs in parallel');
  });

  it('renders full allow_packages, expanded path/forbid caps, and custom rule targets', () => {
    const rendered = renderArchitecturePrompt(
      resolveArchitectureSpec({
        ...DEFAULT_CONFIG.architecture,
        enabled: true,
        preset: 'custom',
        layers: {
          core: {
            paths: ['p1/**', 'p2/**', 'p3/**', 'p4/**', 'p5/**', 'p6/**'],
            allow_packages: ['zod', 'yaml'],
            forbid_packages: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
          },
          emptyAllowed: {
            paths: ['empty/**'],
            allow_packages: [],
          },
        },
        rules: [
          {
            id: 'no-direct-sdk',
            from: ['core'],
            forbid_imports: ['adapters/**'],
            forbid_packages: ['axios'],
            reason: 'Use port abstractions instead.',
          },
        ],
      }),
    )!;

    expect(rendered).toContain('`p6/**`');
    expect(rendered).toContain('allow_packages: zod, yaml');
    expect(rendered).toContain('packages: a, b, c, d, e, f, g');
    expect(rendered).toContain('allow_packages: [] (none)');
    expect(rendered).toContain(
      '- `no-direct-sdk` (from: core; forbid_imports: adapters/**; forbid_packages: axios): Use port abstractions instead.',
    );
    expect(rendered).toContain('multi-file `remediation`');

    const summary = renderArchitecturePreflightSummary(
      resolveArchitectureSpec({
        ...DEFAULT_CONFIG.architecture,
        enabled: true,
        preset: 'hexagonal',
        principles: ['Keep domain pure.'],
      }),
    )!;
    expect(summary).toContain('Architecture (hexagonal)');
    expect(summary).toContain('Layers:');
    expect(summary.length).toBeLessThanOrEqual(600);
  });
});
