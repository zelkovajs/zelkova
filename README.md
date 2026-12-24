<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/site/public/brand/zelkova-lockup-dark.svg">
    <img src="docs/site/public/brand/zelkova-lockup.svg" alt="Zelkova" height="56">
  </picture>
</p>

# Zelkova

Zelkova is a framework for AI agent workflows in TypeScript. An application declares
named workflows, tools, data contexts and models. Zelkova runs each workflow, and it
governs each access to data and to models.

A workflow reaches data only through declared tools, behind access management. A
workflow reaches a model only through the LLM provider. Each outside system, such as a
database or a model vendor, connects through an adapter.

> [!WARNING]
> Zelkova is a beta version. Before 1.0, a new minor version can introduce breaking
> changes. Read the [release notes](https://github.com/zelkovajs/zelkova/releases)
> before you update.

## Status

Zelkova is in the 0.x version line, before version 1.0.

Zelkova does these things now:

- It runs workflows in TypeScript. A run saves each step, so it continues after a
  crash or a restart. A person can approve a step before the run continues.
- A run starts from the console, the HTTP API or a schedule. An AI assistant can start
  it through MCP, and a person can start it from Slack.
- Adapters connect a workflow to databases, HTTP APIs, file storage and AI models. The
  browser adapter automates a website that has no API.
- Roles control each action. Restricted data goes only to an approved model, and model
  budgets limit the cost.
- Two or more instances share one database. An instance recovers the runs of a lost
  instance.

The [status page](https://zelkovajs.com/overview/status) of the documentation website
states the features that Zelkova does not have yet. It also states the limits of this
version.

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

The command exits with the code 0 for success, and with 1 for a failure while it
runs. It exits with 2 for an invalid command line, configuration or application.
`packages/cli/README.md` gives the options of each command.

## Packages

All the packages share one version.

| Package | Role |
| --- | --- |
| [`@zelkovajs/core`](packages/core) | The framework: the application module, the runtime, the system store, the web server, the console and the testing module |
| [`@zelkovajs/cli`](packages/cli) | The `zelkova` command |
| [`create-zelkova`](packages/create-zelkova) | Starts a new project: `npm create zelkova@latest <dir>` |
| [`@zelkovajs/adapter-postgres`](packages/adapter-postgres) | The PostgreSQL database adapter: named, reviewed SQL statements |
| [`@zelkovajs/adapter-http`](packages/adapter-http) | The HTTP API database adapter: named, reviewed requests to a REST API |
| [`@zelkovajs/adapter-gdrive`](packages/adapter-gdrive) | The Google Drive storage adapter: files in a shared drive |
| [`@zelkovajs/adapter-browser`](packages/adapter-browser) | The browser adapter: a workflow step that runs a website in the browser worker, and the files that build the image of that worker |
| [`@zelkovajs/adapter-slack`](packages/adapter-slack) | The Slack chat service adapter: the service that connects a Slack workspace to an instance |
| [`@zelkovajs/model-anthropic`](packages/model-anthropic) | The Anthropic model adapter |
| [`@zelkovajs/model-openai`](packages/model-openai) | The OpenAI-compatible model adapter: OpenAI, Ollama, vLLM and other runtimes that copy the API |
| [`@zelkovajs/key-gcp-kms`](packages/key-gcp-kms) | The Google Cloud KMS key provider: it keeps the master key in a Cloud KMS key |
| [`@zelkovajs/secrets-op`](packages/secrets-op) | The 1Password secret store: it reads each secret from a 1Password vault |
| [`@zelkovajs/adapter-kit`](packages/adapter-kit) | The kit of each adapter: the contracts in `@zelkovajs/adapter-kit/contracts`, and the library of a chat service adapter |

`@zelkovajs/core` has these entry points:

| Entry point | Holds |
| --- | --- |
| `@zelkovajs/core` | What application code imports |
| `@zelkovajs/core/testing` | The testing module and the conformance suites for adapters |
| `@zelkovajs/core/contracts` | The shared types of the core, such as the response types of the `/v1` API |

Each module of the core is a directory under `packages/core/src/`. For example, the
system store is in `packages/core/src/store/`. An adapter imports its contracts from
`@zelkovajs/adapter-kit/contracts`, not from the core.

Most projects import only from `@zelkovajs/core`. `packages/core/README.md` shows an
application module.

## Examples

`examples/monthly-sales-report` is a full example project. Its `monthly-sales-report`
workflow reads a PostgreSQL table of sales, and a model writes the report. The model
can look up a customer and ask for an invoice reminder, which the starter approves. A
report approver approves the report, and then the run saves it as a file.

The example also shows these parts:

- An AI assistant can start the report through MCP.
- An administrator can schedule the report every night, and a person can ask for it in
  Slack.
- The CRM data goes only to a self-hosted model. An administrator can set a model
  budget for each person.
- The master key stays in a key service. A run continues after the loss of its instance.
- The browser adapter downloads a file from a supplier portal that has no API. A person
  renews the login session of the portal.

These tests in `examples/monthly-sales-report/test/` run the scenarios:

| Test | Scenario | Uses in place of a real service |
| --- | --- | --- |
| `scenario.test.ts` | The report, the approvals and the start from an AI assistant | a model script and PGlite |
| `mcp-scenario.test.ts` | The start from an AI assistant, over MCP | a model script and PGlite |
| `chat-scenario.test.ts` | The schedule and the start from Slack | a chat platform in memory, a model script and PGlite |
| `safe-scenario.test.ts` | The restricted data and the model budgets | a fake KMS, a fake model runtime, a model script, a software passkey and PGlite |
| `customer-scenario.test.ts` | The key service and the recovery after the loss of an instance | a fake KMS, a model script, a directory and PGlite |
| `browser-scenario.test.ts` | The supplier portal and its login session | a fake supplier portal, a chat platform in memory, a model script and PGlite |

For the contributors, these checklists state how to run the example by hand, against a
real instance and a real model:

- `docs/milestones/1-first-run.md`
- `docs/milestones/2-approval.md`
- `docs/milestones/3-from-an-ai-assistant.md`
- `docs/milestones/4-every-night-and-from-slack.md`
- `docs/milestones/5-safe-with-real-data.md`
- `docs/milestones/6-running-for-a-customer.md`
- `docs/milestones/7-websites-without-an-api.md`

`examples/custom-console` is a console that the application builds itself. The setting
`console.root` tells the web server to serve it in place of the built-in console. The
console signs a person in, lists the workflows, starts a run and shows the result.
`examples/custom-console/README.md` states how to run it, and its test drives it in a
browser.

## Documentation

The documentation website is at <https://zelkovajs.com/>. It shows
the released version. Its source is in [`docs/site/`](docs/site).

The files below are for the contributors.

| File | What it holds |
| --- | --- |
| [`docs/releasing.md`](docs/releasing.md) | The steps of a release |
| [`docs/decisions/`](docs/decisions) | The records of design decisions |
| [`.cluedoc/`](.cluedoc/README.md) | One paper for each feature, with diagrams |
| [`packages/core/README.md`](packages/core/README.md) | The application module, with an example |
| [`packages/cli/README.md`](packages/cli/README.md) | The `zelkova` command |
| [`packages/create-zelkova/README.md`](packages/create-zelkova/README.md) | The `create-zelkova` command |

The old design document, `WHITEPAPER.md`, is in the git history at the tag `v0.11.0`.

## Work on the repository

This repository uses pnpm 11. Run these commands at the root:

    pnpm install
    pnpm build
    pnpm test

[`CONTRIBUTING.md`](CONTRIBUTING.md) is the short guide for a contributor. Read it
before you start a change. `AGENTS.md` holds the full rules: the workflow of issues,
branches, worktrees and pull requests, and the writing style of the documentation.

## Licence

Zelkova uses the Apache License 2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
