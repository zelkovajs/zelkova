# The documentation website

This directory holds the source of the Zelkova documentation website. The website
uses [VitePress](https://vitepress.dev). The `docs` workflow publishes it from `main`
to <https://kontextmachine.github.io/zelkova/>.

The package `zelkova-docs` is private. npm does not publish it, and the release
workflow does not pack it.

## Commands

Run these commands at the root of the repository:

    pnpm docs:dev      # serve the site on localhost, and reload it on each change
    pnpm docs:build    # build the site into docs/site/.vitepress/dist

The pre-push hook runs `pnpm docs:build`.

## Layout

| Path | What it holds |
| --- | --- |
| `.vitepress/config.ts` | The site settings: `base`, the top navigation and the sidebar |
| `index.md` | The home page |
| `getting-started/` | How to create a project and run its first workflow |
| `concepts/` | The parts of Zelkova, and how they work together |
| `guides/` | The steps for each operation task |
| `reference/` | The configuration values and the options of the `zelkova` command |

Each section starts with its `index.md`. VitePress makes one page from each Markdown
file. This `README.md` is not a page, because `srcExclude` in the config excludes it.

## Add a page

1. Write the Markdown file in the directory of its section, for example
   `concepts/workflows.md`.
2. Add the page to the `items` of its section in `sidebar` in `.vitepress/config.ts`.
   The link is the path without `.md`: `/concepts/workflows`.
3. Run `pnpm docs:build`.

Write each page in the style of the Writing style section of `AGENTS.md`.

## Links

- Link to a different page with a relative path, for example
  `[Workflows](../concepts/workflows.md)`.
- Link to a file of the repository outside `docs/site/` with its full GitHub URL. A
  relative path to such a file is a dead link on the website.

A dead internal link fails the build. This is the link check of the site, so keep
`ignoreDeadLinks` at `false`.

## Code from a file

Do not copy code into a page. Import it from a file that a test or a build checks,
for example a file in `examples/`. The syntax is `<<<` and a path relative to the
Markdown file:

    <<< ../../../examples/monthly-sales-report/zelkova.config.ts

To import only a part of the file, mark the part in the source file with a region:

    // #region config
    export default defineConfig({ ... });
    // #endregion config

Then add the name of the region to the path:

    <<< ../../../examples/monthly-sales-report/zelkova.config.ts#config

A missing file fails the build. VitePress takes the language of the code block from
the file extension. To set the language yourself, add it in braces: `{ts}`.

## Base path

The site lives under `/zelkova/` on GitHub Pages. The `base` constant in
`.vitepress/config.ts` holds this path. Do not write `/zelkova/` in a page. VitePress
adds `base` to each internal link.
