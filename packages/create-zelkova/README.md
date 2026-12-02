# create-zelkova

This package starts a new project for Zelkova, a framework for AI agent workflows.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Use

Zelkova needs Node.js 24 or later and PostgreSQL 16 or later. Run one command:

    npm create zelkova@latest my-app

The command writes a new project into `my-app`. Then it installs the dependencies
with the package manager that started it: npm, pnpm, Yarn or Bun.

    pnpm create zelkova my-app
    yarn create zelkova my-app

If you do not want the install, give `--no-install`. npm needs `--` before the
options of the command:

    npm create zelkova@latest my-app -- --no-install

The command asks no questions. It refuses a directory that exists and is not empty.

## The new project

The project uses PostgreSQL for its data and Anthropic for its model. It has these
parts:

- `zelkova.config.ts`, with the model ID `claude-sonnet-5-5`;
- `src/app.module.ts`, the application module;
- `src/roles.ts`, the roles file;
- one workflow, `summarize-notes`, with one data context and one tool;
- one test, with a fake context and a scripted model.

Each `@zelkovajs/*` dependency gets the version of `create-zelkova`. The `README.md`
of the project states how to run it.

The project allows the postinstall of `@swc/core`: `allowScripts` in `package.json`
for npm, and `allowBuilds` in `pnpm-workspace.yaml` for pnpm. The `README.md` of the
project states the reason.

## Documentation

The documentation website is at <https://zelkovajs.com/>.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
