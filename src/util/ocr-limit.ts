/**
 * Pure timeout/abort wrapper around an {@link OcrEngine} port.
 * Zero dependency on `tesseract.js`, `node:fs`, or `node:url`.
 */

import type { OcrEngine, OcrResult } from '../ports/llm.js';

export interface RecognizeLimit {
  /** Wall-clock cap for this recognize call. Undefined = no timeout. */
  timeoutMs?: number;
  /** External abort signal (e.g. the run's AbortController). */
  signal?: AbortSignal;
}

/**
 * Run one recognize so it can't hang a caller indefinitely: `tesseract.recognize`
 * ignores abort signals and can spend minutes on a malformed/huge image. On
 * timeout or abort we {@link OcrEngine.terminate | terminate} the worker and
 * resolve to empty text.
 */
export function recognizeWithLimit(
  engine: OcrEngine,
  image: Buffer,
  limit: RecognizeLimit = {},
): Promise<OcrResult> {
  const { timeoutMs, signal } = limit;
  if (timeoutMs === undefined && signal === undefined) return engine.recognize(image);
  return new Promise<OcrResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: OcrResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      void engine.terminate();
      finish({ text: '', confidence: 0 });
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (timeoutMs !== undefined) timer = setTimeout(onAbort, timeoutMs);
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });
    void engine.recognize(image).then(
      (res) => finish(res),
      () => finish({ text: '', confidence: 0 }),
    );
  });
}
