# Create a project

## Write the project

Run one command. It writes a new project into the directory `my-app`:

```sh
npm create zelkova@latest my-app
```

The command then installs the dependencies with the package manager that started
it. You can also use a different package manager:

```sh
pnpm create zelkova my-app
yarn create zelkova my-app
```

If you do not want the install, give `--no-install`. npm needs `--` before the
options of the command:

```sh
npm create zelkova@latest my-app -- --no-install
```

The command asks no questions. It refuses a directory that exists and is not empty.

## The files of the project

| File | What it holds |
| --- | --- |
| `zelkova.config.ts` | The settings that change between environments, with the model ID |
| `src/main.ts` | The entry file of `zelkova dev` and `zelkova start` |
| `src/app.module.ts` | The application module: the workflows, the tools, the roles, the data contexts, the adapters and the models |
| `src/roles.ts` | The application roles |
| `src/workflows/summarize-notes.workflow.ts` | The workflow `summarize-notes` |
| `src/contexts/notes.context.ts` | The `notes` data context |
| `src/queries/notes.ts` | The SQL statements of the `app-db` adapter |
| `src/tools/index.ts` | The tool registry |
| `sql/notes.sql` | The notes table, with two sample rows |
| `test/summarize-notes.test.ts` | The test of the workflow |
| `tsconfig.build.json` | The settings of `npm run build`: it compiles `src/` to `dist/` |
| `Dockerfile` and `.dockerignore` | The container image of the project |
| `compose.yaml` | An example deployment with Docker Compose |

The workflow reads the most recent notes through the tool `recent_notes`. Then a
model writes a summary of the notes:

<<< ../../../packages/create-zelkova/template/src/workflows/summarize-notes.workflow.ts

The workflow needs the permission `notes:summarize`. Its tool needs `notes:read`,
and its model needs `model:default`. The role `analyst` grants all three:

<<< ../../../packages/create-zelkova/template/src/roles.ts

[Workflows and runs](../concepts/workflows-and-runs.md) and
[Identity and roles](../concepts/identity-and-roles.md) explain these parts.

## Run the test

Go into the project, and run its test:

```sh
cd my-app
npm test
```

The test replaces the data context with a fake one and the model with a scripted
one. So it needs no database and no API key. Vitest reports two passed tests.

Next, do [the first run](./first-run.md).
