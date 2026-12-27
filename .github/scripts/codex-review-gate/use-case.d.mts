import type { CodexGateConfig } from './domain.mjs';
import type { RunGatePorts, RunGateResult } from './ports.d.mts';

export function runCodexGateUseCase(
  config: CodexGateConfig,
  ports: RunGatePorts,
): Promise<RunGateResult>;
