/**
 * Best-effort outbound adapter for opening an external URL in the user's
 * default browser. Shared by `src/composition/workbench.ts` and
 * `src/tui/launch.tsx` so inbound adapters stay free of `node:child_process`.
 */

export function openExternalUrl(url: string): void {
  import('node:child_process')
    .then(({ spawn }) => {
      const cmd =
        process.platform === 'darwin'
          ? 'open'
          : process.platform === 'win32'
            ? 'start'
            : 'xdg-open';
      const child = spawn(cmd, [url], {
        stdio: 'ignore',
        detached: true,
        shell: process.platform === 'win32',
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
