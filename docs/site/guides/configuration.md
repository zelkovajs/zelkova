# Configuration

An instance reads its configuration once, at startup. The configuration then stays
the same while the process runs. This guide shows where each value comes from, and
how to check the configuration before a start.

[Configuration](../reference/configuration.md) in the reference lists each setting,
its type and its default.

## Where a value comes from

The instance merges three layers. A later layer wins over an earlier layer:

1. The default of each setting.
2. The configuration file, `zelkova.config.ts` in the project root.
3. The environment variables that start with `ZELKOVA__`.

The instance validates the merged result once. If a value is not valid, the startup
stops and lists each problem. An unknown setting is also a problem, in the file and
in a variable. So a typo does not pass silently.

## The configuration file

This is the configuration file of the example project:

<<< ../../../examples/monthly-sales-report/zelkova.config.ts

- `defineConfig` gives the file its type. Your editor then shows a wrong key or a
  wrong type.
- The `app` section holds the values of the application. The application module
  reads them with `setting('app.crm.host')`.
- If the file does not exist, the defaults and the environment give each value. A
  required setting, such as `server.publicUrl`, must then come from the environment.

The configuration never holds a secret. A key named `password`, `secret`, `token` or
`key` must hold the name of a stored secret. The same rule applies to a key whose
last word is one of these words, such as `apiKey`. If the value is not a secret name,
the startup stops. [Secrets and connections](../concepts/secrets-and-connections.md)
explains the stored secrets.

## A file for each environment

`ZELKOVA_CONFIG` names a different configuration file. The path is relative to the
project root. The instance then reads that file in place of `zelkova.config.ts`:

```sh
export ZELKOVA_CONFIG=zelkova.deploy.config.ts
```

The instance reads one file only. It does not merge two files. If `ZELKOVA_CONFIG`
names a file that does not exist, the startup stops.
[Deploy an instance](./deploy.md) shows a file for a deployed instance.

## Environment overrides

A `ZELKOVA__` variable overrides one setting. Make its name from the path of the
setting:

1. Start with `ZELKOVA__`.
2. Write each part of the path in upper case, with `_` between two words.
3. Put `__` between two parts.

| Setting | Variable |
| --- | --- |
| `runtime.maxRunning` | `ZELKOVA__RUNTIME__MAX_RUNNING` |
| `server.publicUrl` | `ZELKOVA__SERVER__PUBLIC_URL` |
| `app.crm.host` | `ZELKOVA__APP__CRM__HOST` |

The instance parses the value by the type of the setting. If the value does not fit
the type, the startup stops:

```text
Startup stopped at step 1: The environment variable ZELKOVA__RUNTIME__MAX_RUNNING must hold a number.
```

An `app` value takes the type of its value in the file. If the file does not hold the
value, the variable gives a string.

## The bootstrap variables

Some values come only from the environment. The instance needs them before it can
open its database:

- `ZELKOVA_DATABASE_URL`, the URL of the PostgreSQL database of the instance.
- `ZELKOVA_MASTER_KEY_PROVIDER`, `ZELKOVA_MASTER_KEY` and `ZELKOVA_MASTER_KEY_REF`,
  the master key settings. [The master key](./master-key.md) explains them.

[Environment variables](../reference/configuration.md#environment-variables) in the
reference lists each variable that only the environment sets.

## Check the application: `zelkova check`

`zelkova check` runs each startup check that needs no database. It connects to no
database, and it starts nothing. So you can run it in CI:

```sh
npx zelkova check
```

The command does three steps:

1. It loads and validates the configuration.
2. It reads the application module, and it checks the workflows, the tools, the data
   contexts, the adapters and the models.
3. It checks the roles against the permissions that the application declares.

If no bootstrap variable is set, the command does not check them. So CI needs no
database URL and no master key. If one bootstrap variable is set, the command checks
each bootstrap variable, as step 1 of the startup does:

- `ZELKOVA_DATABASE_URL` must be set, and it must be a `postgres:` or a
  `postgresql:` URL. The URL must hold a user name, a host name and a database
  name. The [deploy guide](./deploy.md#_2-set-the-environment) states the rule.
- The master key provider must be known, and its key must be set and valid.

A problem with a bootstrap variable stops the check at step 1, as it stops the
startup.

If the command finds no problem, it prints a count and exits with the code 0:

```text
The check found no problem: 1 workflow(s), 1 tool(s), 1 model(s).
```

Otherwise, it prints each problem and exits with the code 2:

```text
Startup stopped at step 1: ZELKOVA_MASTER_KEY must be 32 bytes in Base64.
```

If the project has a built entry file, the command reads it, as `zelkova start` does.
Otherwise, it compiles `src/` first. `--entry` names the built entry file.
[`zelkova check`](../reference/cli.md#zelkova-check) in the reference lists its
options.

## Show the configuration: `zelkova config`

`zelkova config` prints each value of the configuration and the source of the value.
It reads no application module, and it connects to no database:

```sh
ZELKOVA__APP__CRM__HOST=crm-db.internal npx zelkova config
```

This is a part of the output for the example project. In this shell,
`ZELKOVA_DATABASE_URL` and `ZELKOVA_MASTER_KEY` are also set:

```text
Configuration file: /srv/monthly-sales-report/zelkova.config.ts

Setting                        Value                    Source
app.crm.database               "crm"                    file /srv/monthly-sales-report/zelkova.config.ts
app.crm.host                   "crm-db.internal"        environment ZELKOVA__APP__CRM__HOST
app.shutdownTimeout            "45s"                    default
runtime.maxRunning             10                       default

Environment only                    Value                                  Source
ZELKOVA_CONFIG                      (not set)
ZELKOVA_DATABASE_URL                postgres://u:<secret>@db:5432/zelkova  environment
ZELKOVA_MASTER_KEY                  <secret>                               environment
```

The command never prints a secret. It prints `<secret>` in place of these values:

- the master key;
- the token of the secret store in `OP_SERVICE_ACCOUNT_TOKEN`;
- the collector headers in `OTEL_EXPORTER_OTLP_HEADERS` and
  `OTEL_EXPORTER_OTLP_METRICS_HEADERS`;
- the password of each URL.

If the configuration is not valid, the command prints each problem and exits with
the code 2, as `zelkova check` does.

## Next steps

- [Deploy an instance](./deploy.md) puts the project on a server.
- [The `zelkova` command](../reference/cli.md) lists each command and its exit codes.
