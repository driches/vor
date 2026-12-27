// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

// Deployed at https://driches.github.io/vor/.
// `base` must match the repo name so asset + link resolution works under the subpath.
export default defineConfig({
  site: 'https://driches.github.io',
  base: '/vor',
  trailingSlash: 'always',
  integrations: [
    starlight({
      title: 'Vor',
      description:
        'Grounded like a scanner, adaptive like a reviewer. Deterministic security and architecture checks paired with an agentic LLM (Claude, OpenAI, or Ollama) across CLI, dashboard, MCP, and GitHub Actions.',
      logo: {
        light: './src/assets/logo.svg',
        dark: './src/assets/logo-dark.svg',
        replacesTitle: true,
      },
      favicon: '/favicon.svg',
      customCss: ['./src/styles/custom.css'],
      head: [
        {
          tag: 'meta',
          attrs: { name: 'referrer', content: 'strict-origin-when-cross-origin' },
        },
      ],
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/driches/vor',
        },
      ],
      editLink: {
        baseUrl: 'https://github.com/driches/vor/edit/main/',
      },
      sidebar: [
        {
          label: 'Getting started',
          items: [
            { label: 'Overview', link: '/overview/' },
            { label: 'Trigger options', link: '/triggers/' },
            { label: 'Local usage', link: '/local/' },
            { label: 'MCP server', link: '/mcp/' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Configuration', link: '/configuration/' },
            { label: 'Architecture standards', link: '/architecture-standards/' },
            { label: 'Reference documentation', link: '/references/' },
            { label: 'Security scanning', link: '/security-scanning/' },
            { label: 'How it works', link: '/how-it-works/' },
          ],
        },
        {
          label: 'Project',
          items: [
            { label: 'Changelog', link: '/changelog/' },
            { label: 'Security policy', link: '/security/' },
            { label: 'Support', link: '/support/' },
          ],
        },
        {
          label: 'Contributing',
          items: [
            { label: 'Contributing guide', link: '/contributing/' },
            { label: 'AI agent guide', link: '/ai-agent-guide/' },
            { label: 'Code of Conduct', link: '/code-of-conduct/' },
          ],
        },
      ],
    }),
  ],
});
