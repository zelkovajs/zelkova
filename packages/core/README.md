# @zelkovajs/core

The application module of Zelkova, a framework for AI agent workflows. Zelkova runs
named workflows, and it governs each access to data and to models.

This package holds the framework: the application module, the workflow runtime, the
system store, the web server, the console and the testing module. Most projects
import only from `@zelkovajs/core`.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Install

Zelkova needs Node.js 24 or later and PostgreSQL 16 or later. To start a new
project, run one command:

    npm create zelkova@latest my-app

The command writes a project with PostgreSQL, Anthropic, one workflow and one test.
Then it installs the dependencies.

To add Zelkova to an existing project, install the packages:

    npm install @zelkovajs/core zod
    npm install --save-dev @zelkovajs/cli

Add the adapter for each data source and each model vendor. For example:

    npm install @zelkovajs/adapter-postgres @zelkovajs/model-anthropic @zelkovajs/adapter-kit

Each adapter names `@zelkovajs/adapter-kit` as a peer dependency, so install the kit too.

## Entry points

| Entry point | Holds |
| --- | --- |
| `@zelkovajs/core` | What application code imports |
| `@zelkovajs/core/testing` | The testing module, and the conformance suites for adapters |
| `@zelkovajs/core/contracts` | The shared types of the core, such as the response types of the `/v1` API |

The testing module runs PostgreSQL in PGlite, and it runs on Vitest. Install both
before you import `@zelkovajs/core/testing`:

    npm install --save-dev @electric-sql/pglite vitest

## Example

An application module declares the workflows, the tools, the roles, the data
contexts, the adapters and the models:

```ts
import { PostgresAdapter } from '@zelkovajs/adapter-postgres';
import { ZelkovaModule, setting } from '@zelkovajs/core';
import { AnthropicModel } from '@zelkovajs/model-anthropic';

@ZelkovaModule({
  workflows: [MonthlySalesReport],
  tools,
  roles,
  contexts: [CrmContext],
  adapters: {
    'crm-db': PostgresAdapter.configure({
      host: setting('app.crm.host'),
      database: setting('app.crm.database'),
      user: setting('app.crm.user'),
      credentials: 'crm-db',
      operations: crmQueries,
    }),
  },
  models: {
    default: AnthropicModel.configure({ model: setting('app.model'), credentials: 'anthropic' }),
  },
})
export class AppModule {}
```

`zelkova.config.ts` holds the values that change between environments. The
passwords and the API keys are stored secrets, not settings.

The full example is `examples/monthly-sales-report` in the repository. Run it with
`zelkova dev`.

## Documentation

- The documentation website is at <https://zelkovajs.com/>.
- `WHITEPAPER.md` in the repository states the design.
- `SPECS.md` in the repository states the interfaces and the behaviour.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
