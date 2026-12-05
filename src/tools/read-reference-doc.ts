/**
 * Agent tool for reading or searching pre-loaded reference documentation &
 * engineering standards on demand without performing network or disk I/O during
 * the tool loop.
 */

import { z } from 'zod';
import { MAX_REFERENCE_READ_BYTES, recordReferenceRead } from '../agent/run-context.js';
import {
  listReferenceCatalog,
  readReferenceSlice,
  searchReferenceCorpus,
} from '../references/search.js';
import { tool } from './tool-helper.js';
import { jsonResult, textResult, type ToolDeps } from './types.js';

export function makeReadReferenceDocTool(deps: ToolDeps) {
  return tool(
    'read_reference_doc',
    'Reads or searches configured team/org reference documentation and engineering standards. ' +
      'Call with `{ query }` first to locate relevant sections, `{ id, start_line, end_line }` ' +
      'to read an on-demand reference document slice from the catalog, or `{}` to list all available document IDs.',
    {
      id: z.string().min(1).optional().describe('Document ID from the reference docs catalog.'),
      query: z
        .string()
        .min(1)
        .optional()
        .describe('Case-insensitive keyword or phrase to search across all reference docs.'),
      start_line: z.number().int().positive().optional().describe('1-based starting line.'),
      end_line: z.number().int().positive().optional().describe('1-based inclusive end line.'),
    },
    async (args) => {
      const corpus = deps.references;
      if (!corpus || corpus.docs.length === 0) {
        return textResult('No reference documentation is loaded for this review.', true);
      }

      if (args.id) {
        const doc = corpus.docs.find((d) => d.id === args.id);
        if (!doc) {
          return textResult(
            `Reference document '${args.id}' was not found. Available IDs: ${corpus.docs.map((d) => d.id).join(', ')}`,
            true,
          );
        }
        if (doc.placement === 'inline') {
          return jsonResult({
            ok: true,
            id: doc.id,
            in_system_prompt: true,
            note: 'This document is already embedded in your system prompt under "Reference documentation & standards". Refer to the prompt copy instead of re-reading it.',
          });
        }

        const remainingBytes = MAX_REFERENCE_READ_BYTES - deps.runContext.referenceBytesRead;
        if (remainingBytes <= 0) {
          return textResult(
            `Per-run reference read budget exhausted (${MAX_REFERENCE_READ_BYTES} bytes). Rely on slices already read or narrow search matches.`,
            true,
          );
        }

        const res = readReferenceSlice(corpus, {
          id: args.id,
          max_bytes: remainingBytes,
          ...(args.start_line !== undefined ? { start_line: args.start_line } : {}),
          ...(args.end_line !== undefined ? { end_line: args.end_line } : {}),
        });
        if (!res.ok) {
          return textResult(`${res.error} Available IDs: ${res.available_ids.join(', ')}`, true);
        }
        recordReferenceRead(deps.runContext, Buffer.byteLength(res.content, 'utf-8'));
        return jsonResult(res);
      }

      if (args.query) {
        const matches = searchReferenceCorpus(corpus, args.query);
        return jsonResult({
          query: args.query,
          match_count: matches.length,
          matches,
        });
      }

      return jsonResult({
        total_docs: corpus.docs.length,
        docs: listReferenceCatalog(corpus),
      });
    },
  );
}
