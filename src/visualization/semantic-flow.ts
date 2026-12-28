/**
 * Optional LLM-assisted semantic walkthrough generator (Archify-style).
 * Produces a typed `SemanticFlowIR` with source-file receipts verified
 * against the known repository/PR path set before any diagram is rendered.
 */

import { normalizePath } from '../architecture/glob.js';
import type { LLMProvider } from '../ports/llm.js';
import type {
  ChangedFileSummary,
  GenerateSemanticFlowInput,
  GenerateSemanticFlowResult,
} from '../ports/visualization.js';
import {
  semanticFlowInputSchema,
  type SemanticFlowEdge,
  type SemanticFlowIR,
  type SemanticFlowNode,
} from './types.js';

export type { ChangedFileSummary, GenerateSemanticFlowResult };

export interface GenerateSemanticFlowOptions extends GenerateSemanticFlowInput {
  provider: LLMProvider;
}

const SYSTEM_PROMPT = [
  'You are a software architecture visualizer.',
  'Output ONLY a single valid JSON object matching this schema (no prose, no extra keys):',
  '{',
  '  "diagramType": "component" | "sequence" | "dataflow",',
  '  "title": string (concise, max 120 chars),',
  '  "summary": string (1-2 sentences explaining what changed architecturally, max 600 chars),',
  '  "nodes": [{',
  '    "id": string (short alphanumeric/underscore),',
  '    "label": string (max 80 chars),',
  '    "role": "entrypoint" | "service" | "store" | "external" | "ui" | "module",',
  '    "group"?: string,',
  '    "diffStatus": "added" | "modified" | "removed" | "unchanged",',
  '    "receipt"?: { "path": string (repo-relative path from provided context), "line"?: number }',
  '  }],',
  '  "edges": [{',
  '    "from": string (existing node id),',
  '    "to": string (existing node id),',
  '    "label"?: string,',
  '    "kind": "calls" | "reads" | "writes" | "emits" | "depends",',
  '    "isNew"?: boolean',
  '  }]',
  '}',
  'Keep the diagram focused (3-12 nodes) on the behavioral flow introduced or modified by the change.',
  'Only cite file paths that appear in the provided context.',
].join('\n');

function extractJsonObject(rawText: string): string {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

function isSafeKnownPath(rawPath: string, knownPaths: ReadonlySet<string>): string | null {
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) return null;
  if (rawPath.includes('://') || /^javascript:/i.test(rawPath)) return null;
  const norm = normalizePath(rawPath);
  if (!norm || norm.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  return knownPaths.has(norm) ? norm : null;
}

function collectKnownPaths(opts: GenerateSemanticFlowOptions): Set<string> {
  const paths = new Set<string>();
  if (opts.knownPaths) {
    for (const p of opts.knownPaths) {
      const norm = normalizePath(p);
      if (norm) paths.add(norm);
    }
    return paths;
  }
  for (const node of opts.graph.nodes) {
    if (node.path) paths.add(normalizePath(node.path));
    if (node.memberPaths) {
      for (const mp of node.memberPaths) paths.add(normalizePath(mp));
    }
  }
  for (const file of opts.changedFileSummaries ?? []) {
    const norm = normalizePath(file.path);
    if (norm) paths.add(norm);
  }
  return paths;
}

/**
 * Parse raw LLM output into a validated `SemanticFlowIR`, dropping dangling
 * edges and stripping any source receipt whose path is not in `knownPaths`.
 */
export function parseAndValidateSemanticFlow(
  rawText: string,
  knownPaths: ReadonlySet<string>,
): SemanticFlowIR {
  const jsonText = extractJsonObject(rawText);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Semantic flow response was not valid JSON: ${(err as Error).message}`);
  }

  const parsed = semanticFlowInputSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    throw new Error(`Semantic flow schema validation failed: ${detail}`);
  }

  const normalizedKnown = new Set<string>();
  for (const p of knownPaths) {
    const norm = normalizePath(p);
    if (norm) normalizedKnown.add(norm);
  }

  let unverifiedReceiptCount = 0;
  const seenIds = new Set<string>();
  const nodes: SemanticFlowNode[] = [];

  for (const rawNode of parsed.data.nodes) {
    const safeId = rawNode.id.replace(/[^A-Za-z0-9_-]/g, '_');
    if (!safeId || seenIds.has(safeId)) continue;
    seenIds.add(safeId);

    let receipt: SemanticFlowNode['receipt'];
    if (rawNode.receipt) {
      const verifiedPath = isSafeKnownPath(rawNode.receipt.path, normalizedKnown);
      if (verifiedPath) {
        receipt = {
          path: verifiedPath,
          ...(rawNode.receipt.line !== undefined ? { line: rawNode.receipt.line } : {}),
        };
      } else {
        unverifiedReceiptCount += 1;
      }
    }

    nodes.push({
      id: safeId,
      label: rawNode.label,
      role: rawNode.role,
      ...(rawNode.group !== undefined ? { group: rawNode.group } : {}),
      diffStatus: rawNode.diffStatus,
      ...(receipt !== undefined ? { receipt } : {}),
    });
  }

  if (nodes.length === 0) {
    throw new Error('Semantic flow contained zero valid nodes after sanitization.');
  }

  const idLookup = new Map<string, string>();
  for (const rawNode of parsed.data.nodes) {
    const safeId = rawNode.id.replace(/[^A-Za-z0-9_-]/g, '_');
    if (seenIds.has(safeId)) idLookup.set(rawNode.id, safeId);
  }

  const edges: SemanticFlowEdge[] = [];
  for (const rawEdge of parsed.data.edges) {
    const from = idLookup.get(rawEdge.from);
    const to = idLookup.get(rawEdge.to);
    if (!from || !to) continue;
    edges.push({
      from,
      to,
      kind: rawEdge.kind,
      ...(rawEdge.label !== undefined ? { label: rawEdge.label } : {}),
      ...(rawEdge.isNew !== undefined ? { isNew: rawEdge.isNew } : {}),
    });
  }

  return {
    version: 1,
    diagramType: parsed.data.diagramType,
    title: parsed.data.title,
    summary: parsed.data.summary,
    nodes,
    edges,
    unverifiedReceiptCount,
  };
}

function buildUserPrompt(opts: GenerateSemanticFlowOptions): string {
  const sections: string[] = [];

  if (opts.diagramType) {
    sections.push(`Preferred diagramType: ${opts.diagramType}`);
  }
  if (opts.prTitle) {
    sections.push(`PR Title: ${opts.prTitle}`);
  }
  if (opts.prDescription) {
    sections.push(`PR Description:\n${opts.prDescription.slice(0, 1500)}`);
  }

  const nodesSummary = opts.graph.nodes
    .slice(0, 40)
    .map((n) => `- ${n.id} [${n.diffStatus}] group=${n.group} (+${n.additions}/-${n.deletions})`)
    .join('\n');
  sections.push(`Graph Nodes:\n${nodesSummary || '(none)'}`);

  const edgesSummary = opts.graph.edges
    .slice(0, 60)
    .map((e) => `- ${e.from} -> ${e.to} (${e.kind}, ${e.diffStatus})`)
    .join('\n');
  sections.push(`Graph Edges:\n${edgesSummary || '(none)'}`);

  if (opts.changedFileSummaries && opts.changedFileSummaries.length > 0) {
    const fileLines = opts.changedFileSummaries
      .slice(0, 20)
      .map((f) => {
        const header = `- ${f.path} (${f.status}, +${f.additions}/-${f.deletions})`;
        return f.snippet ? `${header}\n  ${f.snippet.slice(0, 400)}` : header;
      })
      .join('\n');
    sections.push(`Changed Files:\n${fileLines}`);
  }

  return sections.join('\n\n');
}

export async function generateSemanticFlow(
  opts: GenerateSemanticFlowOptions,
): Promise<GenerateSemanticFlowResult> {
  const knownPaths = collectKnownPaths(opts);
  const response = await opts.provider.complete(
    [{ role: 'user', content: buildUserPrompt(opts) }],
    [],
    {
      model: opts.model,
      maxOutputTokens: opts.maxOutputTokens ?? 1600,
      system: SYSTEM_PROMPT,
      temperature: opts.temperature ?? 0.1,
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    },
  );

  const flow = parseAndValidateSemanticFlow(response.text, knownPaths);
  return {
    flow,
    usage: {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_tokens ?? 0,
      cacheCreationTokens: response.usage.cache_creation_tokens ?? 0,
    },
  };
}
