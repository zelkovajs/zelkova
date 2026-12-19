---
title: Application and command line
sources:
  - packages/core/src/
  - packages/cli/src/
  - packages/create-zelkova/  # the command that starts a new project
  - SPECS.md  # section "Application, configuration, and command line"
---

# Application and command line

```mermaid
flowchart TB
    subgraph create["Create: steps 1 to 3, exit code 2 on a problem"]
        s1["1. Load and validate the configuration"]
        s2["2. Read the application module, build the registries, check the injection"]
        s3["3. Collect the declared permissions, check the roles"]
    end
    subgraph start["Start: steps 4 to 8, exit code 1 on a problem"]
        s4["4. Open the system store, lock the instance ID"]
        s5["5. Logger, then identity: end old sessions of administrators with no factor"]
        s6["6. Access management and data adapters, then the LLM provider"]
        s7["7. Data contexts, tools, runtime and executor, chat, scheduler"]
        s8["8. Web server: /readyz answers 200"]
    end
    s1 --> s2 --> s3 --> s4 --> s5 --> s6 --> s7 --> s8
```

## Abstract

The application module turns the project of a developer into a running Zelkova instance. It loads the configuration and reads one decorated module class. That class lists the [workflows](../../terms/workflow/README.md), [tools](../../terms/tool/README.md), [roles](../../terms/role/README.md), contexts, adapters and models. Then the module starts each part of the core in a fixed order. The `zelkova` command runs the [instance](../../terms/instance/README.md) and its upkeep.

## Introduction

Each part of the core has its own startup checks and its own settings. Without one place that wires them, each project would repeat the same startup code. Also, a mistake in the order would open an [adapter](../../terms/adapter/README.md) before the store refuses an old database. The application module holds no rules of its own. It decides the order, it gives each part the registrations that the part needs, and it reports all problems of one startup together.

The same module class serves each environment. A value that changes between environments, such as the host of a database, comes from the configuration at startup.

## Related Work

- [Zelkova](../../README.md) — the root paper and the layers of the core.
- [System store](../system-store/README.md) — the migrations that the migrate command applies, and the startup checks of step 4.
- [Logger](../logger/README.md) — the logger that flushes at shutdown, after the runtime stops.
- [Identity](../identity/README.md) — the first owner that the command line creates.
- [Access management](../access-management/README.md) — the roles check of step 3 and the data adapters of step 6.
- [Workflow runs](../workflow-runs/README.md) — the runtime and the executor of step 7.
- [Scheduler](../scheduler/README.md) — the last part of step 7. It stops first after the web server.
- [Tools and data contexts](../tools-and-data-contexts/README.md) — the registries of step 2.
- [LLM provider](../llm-provider/README.md) — the [model adapters](../../terms/adapter/model-adapter/README.md) of step 6.
- [Web server](../web-server/README.md) — the entry point of step 8.
- [Testing module](../testing-module/README.md) — starts the application inside a test, with configuration values in place of the file.
- [Browser worker](browser-worker/README.md) — the child paper: the worker container, its settings and the local worker of the dev command.

## Description

### Configuration

The configuration comes from three layers. A later layer wins over an earlier one:

```
 1. module defaults      each module's Configuration table
 2. configuration file   zelkova.config.ts, or the file that ZELKOVA_CONFIG names
 3. variables            ZELKOVA__RUNTIME__MAX_RUNNING  ->  runtime.maxRunning
```

The testing module can give the values of layer 2 directly. The application then reads no configuration file.

The application module validates the merged result once, and then it runs the settings check of each module. An unknown key, a wrong type or a bad duration stops startup. The error lists every problem, so a typo never passes silently. The configuration records the source of each value: a default, the file, or a variable.

The configuration can name the directory of a custom console, relative to the project root. If that directory holds no start page, startup stops at the first step. The [console](../console/README.md) paper states the choice of the console directory.

Most settings hold a text, a number, a boolean or a list of texts. The console links are a list of objects. So their environment variable holds a JSON array, and the validation then checks each object.

The configuration never holds a secret. A key named password, secret, token or key must hold the name of a secret in the store, such as `connection.crm-db`. Any other value stops startup, and the error does not show the value.

The instance ID also comes from the environment. If no variable sets it, the application module makes it from the host name and the project path. So it stays the same across restarts, and the runtime then recovers the [runs](../../terms/run/README.md) of the instance before a crash. Two instances must not use one ID at the same moment. So at step 4, the instance takes a database lock on its ID and holds it while it runs. A second instance with the same ID stops with the exit code 2, and the error names the ID and `ZELKOVA_INSTANCE_ID`. If the database ends the connection of the lock, the lock goes away. So every ten seconds, the instance checks the connection. After a loss, it takes the lock again. If a different instance took it first, this instance logs an error and stops with the exit code 1. The [workflow runs](../workflow-runs/README.md) paper states the reason. An instance with a different ID recovers the runs of a stopped or lost instance through the sweeper of the runtime.

The telemetry section has two settings: the collector URL and the export interval. The interval must be a duration longer than 0ms. The URL must be an http or https URL.

The database address and the [master key](../../terms/master-key/README.md) are bootstrap values. They come only from the environment, because the store needs them before it can open. At step 1, the database address must be a `postgres:` or a `postgresql:` URL. A Unix socket goes in the `host` parameter of that URL. The URL must also hold a user name, a host name and a database name of 1 to 63 characters. DBOS refuses a URL without them. Step 1 refuses such a URL, so the instance does not stop later when DBOS starts. The error names the variable, but it does not show the value, because the URL can hold a password.

### Settings in the application module

The configuration of an adapter or a model can hold a setting reference to a value under the application section. At step 2, the application module replaces each reference with its value. If the configuration does not set the value, startup stops and names the adapter or the model. Thus one module class connects to a different host in each environment.

### Dependency injection

The container makes one instance of each workflow and each provider. It reads the type of each constructor parameter from the decorator metadata of the compiler.

| Class | May inject |
| --- | --- |
| Workflow | the LLM client, providers |
| Provider | other providers |
| [Data context](../../terms/data-context/README.md) | adapter clients, through the data module |

At step 2, the container checks each class without an instance. A class that asks for a dependency outside its row stops startup, and the error names the class and the dependency. A class with constructor parameters but no metadata stops startup with the compiler settings to turn on. A circle of providers stops startup and shows the circle.

### Startup and shutdown

The hero diagram shows the eight startup steps. A problem in steps 1 to 3 gives the exit code 2, because the configuration or the application is not valid. A problem in a later step gives the exit code 1. If the database lacks a migration, startup stops at step 4, before any adapter opens. A held lock on the instance ID is the one exception to the exit codes: it also stops startup at step 4, but with the exit code 2.

Shutdown runs in the reverse order, inside the shutdown timeout of the application:

```mermaid
flowchart LR
    a["Web server stops new requests"] --> b["Runtime hands back its runs, sets stopped_at"]
    b --> c["Logger flushes"]
    c --> d["Model and data adapters close"]
    d --> f["Lock on the instance ID releases"]
    f --> m["Metrics export the last values"]
    m --> e["Store closes"]
```

The first stop signal starts the shutdown. A second signal ends the process at once. If the shutdown takes longer than the timeout, the process exits with the code 1.

### Metrics

If the configuration sets a collector URL, the instance exports a fixed set of OpenTelemetry metrics over OTLP and HTTP. The default interval is 30 seconds. Without the URL, the instance starts no exporter, and each module records into an empty recorder. The exporter starts after the store opens, because the run gauges read the store. At shutdown it exports the last values once, and then it stops before the store closes.

```
 module             records                             metric
 runtime            unfinished runs, from the database  zelkova.runs (status), zelkova.queue.oldest_seconds
 runtime            each finished run of this instance  zelkova.runs.finished (outcome)
 runtime            each step retry                     zelkova.steps.retries (workflow)
 LLM provider       tokens and cost of each call        zelkova.model.tokens (model, type), zelkova.model.cost_usd (model)
 access, LLM        1 or 0 for each adapter and model   zelkova.adapters.available (adapter, type)
 logger             entries dropped from a full buffer  zelkova.logs.dropped
 web server         each answered request, in seconds   zelkova.http.requests (method, route, status)
```

Each module records through a small interface of the core contracts. So only the application module depends on the OpenTelemetry SDK. A label holds a name of the application, a route pattern or a status. It never holds an [account](../../terms/account/README.md) ID, a run ID or organization data. The instance ID and the version go into the resource of the export, not into a label. A failed export writes one warning, and the next export tries again.

The collector can ask for an auth header. The exporter reads the headers from `OTEL_EXPORTER_OTLP_HEADERS`, and from `OTEL_EXPORTER_OTLP_METRICS_HEADERS` for the metrics only. If both variables set one header, the metrics variable wins. No telemetry setting holds a header, because a header can hold a secret. The exporter reads the variables once, at startup. `zelkova config` prints `<secret>` in place of each value.

### The command line

| Command | Does |
| --- | --- |
| start | Imports the built entry file, which creates and starts the application |
| dev | Prepares a development database, then compiles and runs the source, and restarts it after each change |
| check | Runs startup steps 1 to 3 and exits; it connects to no database, for CI |
| config | Prints each configuration value in effect and its source; it prints a placeholder for each secret value |
| migrate | Applies the migrations and the upgrade hooks; the status option only lists them |
| keys rewrap | Wraps each [data key](../../terms/data-key/README.md) with a new master key; no encrypted row changes |
| accounts create-owner | Creates the first owner, or a recovery owner, and prints the invitation URL; the role option gives the owner application roles |
| accounts reset-factors | Issues a new invitation for an active person; its acceptance deletes the passkeys and the TOTP of the account |

One table in the CLI holds each command, its options, its environment variables and the meaning of its exit codes. The usage text of the command line comes from that table. The build of the documentation website reads that table and the configuration schema, which holds the description of each setting. Then it generates the two reference pages. So a new command or a new setting appears on the site with no change to a page. A test fails if a setting has no description.

The dev command refuses to run in production. It uses the database of the database address, and it starts no database. On its first run it makes a development master key in the local state directory. It applies the migrations of Zelkova and of the application, and prints an owner invitation if no active owner exists. Before each restart, it applies the application migrations of the new source.

The dev command compiles with SWC, because SWC keeps the decorator metadata. It runs the application in a child process with its own process group, so one stop signal reaches the child once.

A project can depend on `@zelkovajs/adapter-browser` and have no worker URL. Then the dev command also starts a local browser worker in Docker, and stops it at its end. The [browser worker](browser-worker/README.md) paper states the steps.

The role option of create-owner reads the roles file through the built entry file, as the start command does. If the project has no build output, the command compiles the source as the dev command does, into a temporary directory, and deletes that directory after the read. While the command reads it, the create step of the application stops before step 1, so nothing opens. If the roles file does not declare a name, the command exits with the code 2 and creates no account.

The check command reads the application module in the same way. Then it runs steps 1 to 3 with the same code as the create step. It connects to no database and to no key service, so a CI job needs neither. If the environment sets no bootstrap variable, the command does not check them. If it sets one, the command checks each bootstrap variable with the rules of step 1. Then a missing variable is a problem too, as at startup. A bootstrap problem stops the command at step 1, as it stops startup. Otherwise, the command reports all problems of steps 2 and 3 in one run. It exits with the code 2 if a problem exists. A class with no decorator metadata gives a problem that names the class and the compiler settings to turn on. If no problem exists, the command prints the number of workflows, tools and models.

The keys rewrap command reads the old master key from the usual master key variables. It reads the new master key from the same variables with `NEW_` after `ZELKOVA_`, for example `ZELKOVA_NEW_MASTER_KEY`. A missing or bad variable gives the exit code 2. A failure in the database gives the exit code 1, and each data key stays as it was. A run that rewraps a data key writes one `keys.rewrap` admin entry in the same transaction. The entry holds the count of data keys and the provider and reference of each master key, but no key material. A run that changes nothing writes no entry. After a success, the operator puts the new key in the master key variables and restarts each instance.

The config command loads the configuration as step 1 does, and it reads no application module and no database. It prints each value of each section, with its source: the default, the file or the variable. It reads the sections from the loaded configuration, so a new section appears without a change to the command. Then it prints the variables that only the environment sets. The command shows the placeholder `<secret>` in place of the master key and in place of each password in a URL. If a database address is not a URL, the command shows only the placeholder. A key such as `clientSecret` holds the name of a stored secret, so the command shows that name.

### A new project

The `create-zelkova` package starts a new project. `npm create zelkova@latest <dir>` runs it, and it asks no questions. It refuses a directory that exists and is not empty.

```
 create-zelkova <dir>
 1. copy the template          zelkova.config.ts, src/roles.ts, src/app.module.ts,
                               one workflow, one data context, one tool, one test,
                               Dockerfile, .dockerignore, compose.yaml
 2. write package.json         each @zelkovajs/* dependency at the version of create-zelkova,
                               @zelkovajs/cli under dependencies, for the image,
                               allowScripts for the @swc/core postinstall (npm),
                               the scripts dev, build, start, migrate, test, typecheck
    write pnpm-workspace.yaml  allowBuilds for the same script (pnpm)
 3. install                    with the package manager of npm_config_user_agent,
                               unless --no-install
```

The template uses the PostgreSQL adapter for its data and the Anthropic adapter for its model. The `@swc/core` postinstall checks the native SWC binary and installs `@swc/wasm` if the binary does not load. pnpm 11 stops the install when it skips a script that no setting allows, so the new project allows this script. The `build` script compiles `src/` with `tsconfig.build.json` to `dist/`. So the entry is `dist/main.js`, the default entry of the start command, and the `start` script gives no `--entry`. A test writes a project into an empty directory, compiles it as the dev command does, typechecks it, and runs its own test against the workspace packages. A second test runs `npm run build` in a new project and checks that `dist/main.js` exists and that `dist/` holds no test.

### The container image

The `Dockerfile` of a new project has two stages. The build stage starts from `node:24-trixie-slim`. It installs from the lockfile with npm, pnpm or yarn, runs the `build` script, and installs again without the dev dependencies. The runtime stage starts from the distroless image `gcr.io/distroless/nodejs24-debian13:nonroot`, so it has no shell. It copies `package.json`, each `zelkova*.config.ts` file, `dist/` and `node_modules/` into `/app`. Root owns these files, and the process runs as UID 65532.

```
 docker build                      docker run <image> [command]
 build stage (node, shell)         runtime stage (distroless)
   install from the lockfile  ──►    /app/package.json, zelkova*.config.ts
   build                             /app/dist, /app/node_modules (production)
   install without dev deps          ENTRYPOINT node .../@zelkovajs/cli/dist/bin.js
                                     CMD start        (or migrate, check, ...)
```

The example project is a member of the pnpm workspace, so its own `Dockerfile` builds from the root of the repository with `pnpm deploy`. A test checks that its runtime stage is equal to the runtime stage of the template. `scripts/check-image.mjs` builds the image of a new project from tarballs of the checkout. It runs `migrate` and `start` against a PostgreSQL container, and lists the files of the image. It also builds the image of the example and runs `check` in it. No hook runs this script, because it needs Docker and the npm registry.

The `compose.yaml` of a new project runs the image with PostgreSQL on one server. It gives `ZELKOVA_MASTER_KEY` an empty default, and the core reads an empty value as an unset one. So an override file can select `gcp-kms` with no edit of `compose.yaml`, and the `env` provider still stops at startup without a key. The service `app` has a `stop_grace_period` of 60 seconds, more than the default `app.shutdownTimeout` of 45 seconds.

### Tests

The tests start the application on an embedded PostgreSQL with the in-memory engine of the runtime, because the durable engine does not run on that database. A manual check ran the dev command and the start command on a PostgreSQL server with the durable engine.

## Conclusion

The application module is the one place that knows the order of the core. Read the [system store](../system-store/README.md) for the migrations and step 4, and the [workflow runs](../workflow-runs/README.md) for the executor that step 7 starts.
