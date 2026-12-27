/**
 * Best-effort outbound adapter for opening an external URL in the user's
 * default browser. Shared by `src/composition/workbench.ts` and
 * `src/tui/launch.tsx` so inbound adapters stay free of `node:child_process`.
 */

export function openExternalUrl(url: string): void {
  // The URL parser can silently strip control characters from a destination.
  if (/[\0-\x1f\x7f]/.test(url) || !URL.canParse(url)) return;
  const destination = new URL(url);
  if (!['http:', 'https:'].includes(destination.protocol)) return;
  import('node:child_process')
    .then(({ spawn }) => {
      const cmd =
        process.platform === 'darwin'
          ? 'open'
          : process.platform === 'win32'
            ? 'explorer.exe'
            : 'xdg-open';
      const child = spawn(cmd, [destination.href], {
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
      /* Opening a browser is optional on headless systems. */
    });
}
