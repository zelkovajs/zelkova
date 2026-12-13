# A Zelkova project

`create-zelkova` made this project. It has one workflow, `summarize-notes`. The
workflow reads notes from a PostgreSQL table, and an Anthropic model writes a summary.

## What you need

- Node.js 24 or later.
- A PostgreSQL 16 server or later.
- An Anthropic API key.

## Files

| File | What it holds |
| --- | --- |
| `zelkova.config.ts` | The settings that change between environments, with the model ID |
| `src/app.module.ts` | The application module: the workflows, the tools, the roles, the data contexts, the adapters and the models |
| `src/roles.ts` | The application roles |
| `src/workflows/summarize-notes.workflow.ts` | The workflow |
| `src/contexts/notes.context.ts` | The `notes` data context |
| `src/queries/notes.ts` | The SQL statements of the `app-db` adapter |
| `sql/notes.sql` | The notes table, with two sample rows |
| `test/summarize-notes.test.ts` | The test of the workflow, with a fake context and a scripted model |
| `tsconfig.build.json` | The settings of `npm run build`: it compiles `src/` to `dist/` |
| `Dockerfile` | The container image: the build output and the production dependencies, with no shell |
| `.dockerignore` | The files that the image build does not read, with the local state of `zelkova dev` |
| `compose.yaml` | An example deployment with Docker Compose: the instance from the image, PostgreSQL and a browser worker |
| `pnpm-workspace.yaml` | The pnpm settings: the install scripts that pnpm runs |

## Install scripts

The project allows one install script, the postinstall of `@swc/core`.
`package.json` allows it for npm in `allowScripts`. `pnpm-workspace.yaml` allows it
for pnpm in `allowBuilds`.

The script checks the native SWC binary for your platform. If the binary does not
load, the script installs `@swc/wasm` in its place. On a platform with a native
binary, the script changes nothing. `npm run dev` and the test use SWC to compile
TypeScript.

Without the setting, npm prints an `allow-scripts` warning. pnpm 11 skips the script
and stops the install with `ERR_PNPM_IGNORED_BUILDS`. If you upgrade `@swc/core`,
change the version in both settings.

## Run the test

The test needs no database and no API key:

    npm test

## Build and start

`npm run dev` compiles the project itself. For a server, compile the project once,
and then start the built entry file:

    npm run build
    npm start

`npm run build` writes `dist/main.js`, and `zelkova start` reads that file. The
instance needs the variables of step 3 below. The deploy guide of the Zelkova
documentation states each step on a server.

`Dockerfile` builds a container image of the project. The image needs the lockfile
of the first install:

    docker build -t my-app .

The image runs `zelkova start`. It has no shell, so give a one-off command in place
of `start`, for example `docker run --rm <variables> my-app migrate`.

`compose.yaml` runs the image with Docker Compose. Its first lines state the commands.
The service `browser-worker` starts only with `--profile browser`. It needs the
package `@zelkovajs/adapter-browser` in the project.

## Run the instance

1. Create the database of the instance and the database of the notes:

       createdb zelkova_dev
       createdb app

2. Create the database user of the `app-db` adapter, and the notes table:

       psql -d app -c "create role app_reader login password 'choose-a-password'"
       psql -d app -f sql/notes.sql
       psql -d app -c "grant select on notes to app_reader"

3. Start the instance. `zelkova dev` uses the `env` secret store, so the two
   credentials go in `ZELKOVA_SECRET__*` variables:

       export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@localhost:5432/zelkova_dev
       export ZELKOVA_SECRET__APP_DB=choose-a-password
       export ZELKOVA_SECRET__ANTHROPIC='<Anthropic API key>'
       npm run dev

4. Open the URL that the command prints, and set the password of the first owner.

The instance needs two secrets: `connection.app-db` names `ZELKOVA_SECRET__APP_DB`,
and `model.anthropic` names `ZELKOVA_SECRET__ANTHROPIC`. Until you set them, the
instance starts without the adapter and the model.

The page "The first run" of the Zelkova documentation states how to set the secrets
and how to give the owner the `analyst` role:
<https://zelkovajs.com/getting-started/first-run.html>.
