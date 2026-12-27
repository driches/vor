import type { IncomingMessage } from 'node:http';

export function isJsonContentType(contentType: string | undefined): boolean {
  return contentType?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
}

// Empty is a deliberate dashboard request for a default review. Invalid JSON
// must never be treated as empty because that could start a paid review.
type ParsedBody =
  | { kind: 'empty' }
  | { kind: 'json'; value: unknown }
  | { kind: 'too_large' }
  | { kind: 'timeout' }
  | { kind: 'invalid' };

export function parseBody(text: string): ParsedBody {
  if (text.trim().length === 0) return { kind: 'empty' };
  try {
    return { kind: 'json', value: JSON.parse(text) };
  } catch {
    return { kind: 'invalid' };
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs = 30_000,
): Promise<ParsedBody> {
  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { kind: 'too_large' };
    }
  }

  return new Promise<ParsedBody>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: ParsedBody): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('close', onClose);
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ kind: 'timeout' });
    }, timeoutMs);
    timer.unref();

    const onData = (chunk: Buffer | Uint8Array): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        finish({ kind: 'too_large' });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      finish(parseBody(Buffer.concat(chunks).toString('utf-8')));
    };

    const onError = (): void => {
      finish({ kind: 'invalid' });
    };

    // A clean end removes this listener before close. An interrupted upload
    // must never become a default dashboard review (#5068878341).
    const onClose = (): void => {
      if (req.destroyed || !req.complete) onError();
    };

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('close', onClose);
  });
}
