import type { CodexGateConfig } from './domain.mjs';
import type {
  ReevaluateShaResult,
  ResolveTargetsResult,
  RunGatePorts,
  RunGateResult,
} from './ports.d.mts';

export function resolveGateTargetsUseCase(
  config: CodexGateConfig,
  ports: RunGatePorts,
): Promise<ResolveTargetsResult>;

export function runReevaluateShaUseCase(
  config: CodexGateConfig,
  ports: RunGatePorts,
): Promise<ReevaluateShaResult>;

export function runCodexGateUseCase(
  config: CodexGateConfig,
  ports: RunGatePorts,
): Promise<RunGateResult>;
