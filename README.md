# Zelkova

Zelkova is a framework for AI agent workflows in TypeScript. An application declares
named workflows, tools, data contexts and models. Zelkova runs each workflow, and it
governs each access to data and to models.

A workflow reaches data only through declared tools, behind access management. A
workflow reaches a model only through the LLM provider. Each outside system, such as a
database or a model vendor, connects through an adapter.

## Status

Zelkova is at version 0.1. Version 0.1.0 completes milestone 1, "First run". The API
can change in each minor version until 1.0.

`WHITEPAPER.md`, section Milestones, states the plan for the next milestones.

## Quick start

Zelkova needs Node.js 24 or later and PostgreSQL 16 or later.

1. Create a new project:

       npm create zelkova@latest my-app

2. Go into the project, and run its test. The test needs no database and no API key:

       cd my-app
       npm test

3. Set `ZELKOVA_DATABASE_URL` to the PostgreSQL database of the instance:

       createdb zelkova_dev
       export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@localhost:5432/zelkova_dev

4. Start the instance. The `dev` script runs `zelkova dev`:

       npm run dev

5. Open the URL that the command prints, and set the password of the first owner.

The workflow of the new project also needs its own notes database and two stored
secrets. The `README.md` of the new project states these steps.
`packages/create-zelkova/template/README.md` holds the same text.

## The `zelkova` command

| Command | What it does |
| --- | --- |
| `zelkova dev` | Runs the application from source, and restarts it on each change |
| `zelkova start` | Runs the built application |
| `zelkova check` | Runs the startup checks that need no database, for CI |
| `zelkova config` | Prints each configuration value in effect and its source |
| `zelkova migrate` | Applies the migrations, or lists them with `--status` |
| `zelkova keys rewrap` | Wraps each data key with a new master key |
| `zelkova accounts create-owner` | Creates the first owner, or a recovery owner |

Version 0.1.0 on npm has `dev`, `start`, `migrate` and `accounts create-owner`. The
`check`, `config` and `keys rewrap` commands are on `staging`, for the next release.

The command exits with the code 0 for success, and with 1 for a failure while it
runs. It exits with 2 for an invalid command line, configuration or application.
`packages/cli/README.md` gives the options of each command.

## Packages

All the packages share one version.

| Package | Role |
| --- | --- |
| [`@zelkovajs/access`](packages/access) | Access management: the roles file, permission checks and the data adapters |
| [`@zelkovajs/adapter-postgres`](packages/adapter-postgres) | The PostgreSQL database adapter: named, reviewed SQL statements |
| [`@zelkovajs/cli`](packages/cli) | The `zelkova` command |
| [`@zelkovajs/console`](packages/console) | The console: the single-page web client that the web server serves |
| [`@zelkovajs/contracts`](packages/contracts) | The types and rules that each Zelkova module shares |
| [`@zelkovajs/core`](packages/core) | The application module: configuration, dependency injection, startup and shutdown |
| [`create-zelkova`](packages/create-zelkova) | Starts a new project: `npm create zelkova@latest <dir>` |
| [`@zelkovajs/data`](packages/data) | The data contexts and the database adapters |
| [`@zelkovajs/identity`](packages/identity) | Identity: accounts, invitations, sign-in, sessions and roles |
| [`@zelkovajs/llm`](packages/llm) | The LLM provider: the only path from a workflow to a model |
| [`@zelkovajs/logger`](packages/logger) | The logger: the record of what happens |
| [`@zelkovajs/model-anthropic`](packages/model-anthropic) | The Anthropic model adapter |
| [`@zelkovajs/runtime`](packages/runtime) | The runtime: the workflow decorator, the router and the run service |
| [`@zelkovajs/server`](packages/server) | The web server: the `/v1` API, sign-in, the console files and the health checks |
| [`@zelkovajs/store`](packages/store) | The system store: the PostgreSQL connection, migrations, encryption and stored secrets |
| [`@zelkovajs/testing`](packages/testing) | Test support: the testing module and the conformance suites for adapters |
| [`@zelkovajs/tools`](packages/tools) | The tools module: the tool registry, `fromOperation` tools and `ctx.tools` |

Most projects import only from `@zelkovajs/core`. `packages/core/README.md` shows an
application module.

## Example

`examples/monthly-sales-report` is the example project of milestone 1. Its
`monthly-sales-report` workflow reads a PostgreSQL table of sales, and a model writes
the report.

`docs/milestones/1-first-run.md` states how to run the example by hand, against a real
instance and a real model. `examples/monthly-sales-report/test/scenario.test.ts` runs
the same scenario as a test.

## Documentation

The documentation website is at <https://kontextmachine.github.io/zelkova/>. It shows
the released version. Its source is in [`docs/site/`](docs/site).

The files below are for the contributors.

| File | What it holds |
| --- | --- |
| [`WHITEPAPER.md`](WHITEPAPER.md) | The design of Zelkova, and the plan of the milestones |
| [`SPECS.md`](SPECS.md) | The specification of each module |
| [`docs/releasing.md`](docs/releasing.md) | The steps of a release |
| [`docs/decisions/`](docs/decisions) | The records of design decisions |
| [`.cluedoc/`](.cluedoc/README.md) | One paper for each feature, with diagrams |
| [`packages/core/README.md`](packages/core/README.md) | The application module, with an example |
| [`packages/cli/README.md`](packages/cli/README.md) | The `zelkova` command |
| [`packages/create-zelkova/README.md`](packages/create-zelkova/README.md) | The `create-zelkova` command |

## Work on the repository

This repository uses pnpm 11. Run these commands at the root:

    pnpm install
    pnpm build
    pnpm test

`AGENTS.md` states the workflow of issues, branches, worktrees and pull requests. It
also states the writing style of the documentation. Read it before you start a change.

## Licence

Zelkova uses the Apache License 2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
