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
  type OrchestratorPorts,
} from './orchestrator-core.js';

export {
  runReviewOrchestrator,
  type OrchestratorInput,
  type OrchestratorOutput,
  type OrchestratorPorts,
};

export async function runOrchestrator(input: OrchestratorInput): Promise<OrchestratorOutput> {
  return runReviewOrchestrator(input, createActionOrchestratorPorts(input));
}
