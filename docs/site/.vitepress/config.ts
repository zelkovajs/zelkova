import { defineConfig, type DefaultTheme } from 'vitepress';

// The path of the site on its host. GitHub Pages serves the site at the root of
// the custom domain zelkovajs.com (#192), so `base` is '/'. Change the path here,
// and nowhere else.
const base = '/';

// The sidebar has one group for each section. Add a page to a section here, in
// the order that a reader reads the pages. Each link is the path of the Markdown
// file under docs/site/, without the `.md` extension.
const sidebar: DefaultTheme.Sidebar = [
  {
    text: 'Overview',
    link: '/overview/',
    items: [
      { text: 'Why Zelkova', link: '/overview/why' },
      { text: 'The structure', link: '/overview/architecture' },
      { text: 'Core ideas', link: '/overview/core-ideas' },
      { text: 'Compared with other tools', link: '/overview/comparison' },
      { text: 'Status and limits', link: '/overview/status' },
    ],
  },
  {
    text: 'Getting started',
    link: '/getting-started/',
    items: [
      { text: 'Create a project', link: '/getting-started/create-a-project' },
      { text: 'The first run', link: '/getting-started/first-run' },
      { text: 'Add an approval', link: '/getting-started/approval' },
      { text: 'From an AI assistant', link: '/getting-started/from-an-ai-assistant' },
      { text: 'Every night, and from Slack', link: '/getting-started/every-night-and-from-slack' },
      { text: 'Safe with real data', link: '/getting-started/safe-with-real-data' },
    ],
  },
  {
    text: 'Concepts',
    link: '/concepts/',
    items: [
      { text: 'Workflows and runs', link: '/concepts/workflows-and-runs' },
      { text: 'Identity and roles', link: '/concepts/identity-and-roles' },
      { text: 'Secrets and connections', link: '/concepts/secrets-and-connections' },
      { text: 'Data security', link: '/concepts/data-security' },
      { text: 'File contexts', link: '/concepts/file-contexts' },
      { text: 'Restricted contexts', link: '/concepts/restricted-contexts' },
      { text: 'Model budgets and usage', link: '/concepts/model-budgets' },
      { text: 'The console', link: '/concepts/console' },
      { text: 'Workflows as APIs', link: '/concepts/workflows-as-apis' },
      { text: 'Chat', link: '/concepts/chat' },
    ],
  },
  {
    text: 'Guides',
    link: '/guides/',
    items: [
      { text: 'Configuration', link: '/guides/configuration' },
      { text: 'Deploy an instance', link: '/guides/deploy' },
      { text: 'Arrangement A', link: '/guides/arrangement-a' },
      { text: 'Arrangement B', link: '/guides/arrangement-b' },
      { text: 'Backup and restore', link: '/guides/backup-and-restore' },
      { text: 'Reach the office through Tailscale', link: '/guides/tailscale' },
      { text: 'The master key', link: '/guides/master-key' },
      { text: 'Read secrets from 1Password', link: '/guides/1password' },
      { text: 'Build a custom console', link: '/guides/custom-console' },
      { text: 'Write an action tool', link: '/guides/action-tools' },
      { text: 'Offer tools to a model', link: '/guides/model-tools' },
      { text: 'Send images to a model', link: '/guides/model-images' },
      { text: 'Read an HTTP API', link: '/guides/http-api' },
      { text: 'Read a PostgreSQL database', link: '/guides/postgres' },
      { text: 'Migrate an application database', link: '/guides/app-migrations' },
      { text: 'Automate a website', link: '/guides/browser-adapter' },
      { text: 'Use an Anthropic model', link: '/guides/anthropic' },
      { text: 'Use an OpenAI-compatible model', link: '/guides/openai-compatible' },
      { text: 'Write an adapter', link: '/guides/write-an-adapter' },
      { text: 'Write a chat service adapter', link: '/guides/chat-service-adapter' },
      { text: 'Connect Slack', link: '/guides/slack' },
      { text: 'Connect an MCP client', link: '/guides/mcp-client' },
      { text: 'Run a workflow on a schedule', link: '/guides/schedules' },
      { text: 'Run workflows from CI', link: '/guides/service-accounts' },
      { text: 'Testing', link: '/guides/testing' },
    ],
  },
  {
    text: 'Reference',
    link: '/reference/',
    // The build generates the first two pages from the code: docs/site/scripts/generate-reference.ts.
    items: [
      { text: 'Configuration', link: '/reference/configuration' },
      { text: 'The zelkova command', link: '/reference/cli' },
      { text: 'The zelkova-browser command', link: '/reference/zelkova-browser' },
    ],
  },
];

export default defineConfig({
  base,
  lang: 'en',
  title: 'Zelkova',
  description: 'A framework for AI agent workflows in TypeScript.',
  // A dead internal link fails the build. This is the default, and the link
  // check of the site. Do not change it.
  ignoreDeadLinks: false,
  lastUpdated: false,
  // This file is the guide for the authors of the site, not a page.
  srcExclude: ['README.md'],
  // The brand files are in public/brand/. The console and the root README.md use them too.
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}brand/zelkova-mark-on-primary.svg` }]],
  themeConfig: {
    logo: { light: '/brand/zelkova-lockup.svg', dark: '/brand/zelkova-lockup-dark.svg', alt: 'Zelkova' },
    siteTitle: false,
    nav: [
      { text: 'Overview', link: '/overview/' },
      { text: 'Getting started', link: '/getting-started/' },
      { text: 'Concepts', link: '/concepts/' },
      { text: 'Guides', link: '/guides/' },
      { text: 'Reference', link: '/reference/' },
    ],
    sidebar,
    socialLinks: [{ icon: 'github', link: 'https://github.com/zelkovajs/zelkova' }],
    search: { provider: 'local' },
    editLink: {
      pattern: 'https://github.com/zelkovajs/zelkova/edit/staging/docs/site/:path',
      text: 'Edit this page on GitHub',
    },
  },
});
