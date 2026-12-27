/**
 * Best-effort outbound adapter for opening an external URL in the user's
 * default browser. Shared by `src/composition/workbench.ts` and
 * `src/tui/launch.tsx` so inbound adapters stay free of `node:child_process`.
 */

const CONTROL_CHARS_RE = /[\0-\x1f\x7f]/;

/**
 * Allow only HTTP(S) URLs without control characters before spawning an
 * OS browser handler. Returns the normalized URL string or `null`.
 */
export function isSafeExternalHttpUrl(raw: string): string | null {
  if (!raw || CONTROL_CHARS_RE.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    /* malformed URL is rejected */
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.href;
}

export function openExternalUrl(url: string): void {
  const safeUrl = isSafeExternalHttpUrl(url);
  if (!safeUrl) return;
  import('node:child_process')
    .then(({ spawn }) => {
      const child =
        process.platform === 'win32'
          ? spawn('rundll32', ['url.dll,FileProtocolHandler', safeUrl], {
              stdio: 'ignore',
              detached: true,
              shell: false,
            })
          : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [safeUrl], {
              stdio: 'ignore',
              detached: true,
              shell: false,
            });
      child.on('error', () => {
        /* no browser available — ignore */
      });
      child.unref();
    })
    .catch(() => {
      /* ignore */
    });
}
