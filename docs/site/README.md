# The documentation website

This directory holds the source of the Zelkova documentation website. The website
uses [VitePress](https://vitepress.dev). The `docs` workflow publishes it from `main`
to <https://zelkovajs.com/>.

The package `zelkova-docs` is private. npm does not publish it, and the release
workflow does not pack it.

## Commands

Run these commands at the root of the repository:

    pnpm docs:dev      # serve the site on localhost, and reload it on each change
    pnpm docs:build    # build the site into docs/site/.vitepress/dist

The pre-push hook runs `pnpm docs:build`.

## Generated pages

The build generates two pages of `reference/` from the code. Git does not hold them,
and `.gitignore` lists them.

| Page | Source |
| --- | --- |
| `reference/configuration.md` | `CONFIG_SCHEMA` in `packages/core/src/config-schema.ts`, and `ENVIRONMENT_VARIABLES` in `packages/cli/src/config.ts` |
| `reference/cli.md` | `COMMANDS` in `packages/cli/src/commands.ts`, and `EXIT_CODES` in `packages/core/src/errors.ts` |

`scripts/generate-reference.ts` writes both pages. `pnpm docs:build` and
`pnpm docs:dev` run it first. To run it alone, run `pnpm --filter zelkova-docs run reference`.

The script reads the TypeScript sources through Vite with `vitest.config.ts`, so the
site needs no `pnpm build`. To change a reference page, change its source in the code.
A test in `packages/core` fails if a setting has no description.

## Layout

| Path | What it holds |
| --- | --- |
| `.vitepress/config.ts` | The site settings: `base`, the top navigation and the sidebar |
| `scripts/` | The script that generates the reference pages |
| `index.md` | The home page |
| `getting-started/` | How to create a project and run its first workflow |
| `concepts/` | The parts of Zelkova, and how they work together |
| `guides/` | The steps for each operation task |
| `reference/` | The configuration values and the options of the `zelkova` command. The build generates two of its pages |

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

GitHub Pages serves the site at the root of the custom domain `zelkovajs.com`. The
`base` constant in `.vitepress/config.ts` holds this path, `/`. Do not write the base
path in a page. VitePress adds `base` to each internal link.
