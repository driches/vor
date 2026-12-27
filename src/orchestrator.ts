/**
 * Public orchestrator composition facade.
 * Wires default Action outbound adapters via `createActionOrchestratorPorts()`
 * and delegates the review flow to `runReviewOrchestrator()`.
 */

import { createActionOrchestratorPorts } from './composition/action.js';
import {
  runReviewOrchestrator,
  type OrchestratorInput,
  type OrchestratorOutput,
} from './orchestrator-core.js';

export { type OrchestratorInput, type OrchestratorOutput };

export async function runOrchestrator(input: OrchestratorInput): Promise<OrchestratorOutput> {
  return runReviewOrchestrator(input, createActionOrchestratorPorts(input));
}
