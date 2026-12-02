# Testing

The entry point `@zelkovajs/core/testing` holds two tools for tests. Each tool
starts a real Zelkova application in the test process, on a new embedded PostgreSQL.
A test needs no database server and no model.

| Tool | Use it for |
| --- | --- |
| `createTestingModule` | A test of workflows, tools and contexts. The test starts each run, and the test moves the clock. The module starts no web server |
| `startTestInstance` | A test through HTTP, for example a browser test of a custom console. The instance serves the console and the API on a local URL |

Both tools need the package `@electric-sql/pglite` in the dev dependencies of the
project. Both tools run under Vitest with the SWC transform `unplugin-swc`, because
the default transform drops the decorator metadata of the application classes.

## Test a custom console in a browser

`startTestInstance` takes the application module and starts it on a free local port.
The option `consoleRoot` names the directory of the built console. The instance then
serves that directory in place of the setting `console.root`.

The test of the example console starts its instance with these lines:

<<< ../../../examples/custom-console/test/support/instance.ts#start-test-instance

These are the options:

| Option | What it does |
| --- | --- |
| `cwd` | The project root. The instance reads `zelkova.config.ts` there, if the file exists. The default is the current directory |
| `consoleRoot` | The directory of the console files. `null` serves no console. Without the option, the settings `console.enabled` and `console.root` decide |
| `env` | The `ZELKOVA__` variables of the instance, for example `ZELKOVA__SERVER__ALLOWED_ORIGINS`. The instance does not read `process.env` |

The instance sets `server.publicUrl` and `server.port` itself. The property `url`
gives the public URL, for example `http://localhost:41234`.

### Invite the first person

A new instance has no account. The property `app` gives the started application, and
`app.modules()` gives its modules. The test invites an owner through the identity
module:

<<< ../../../examples/custom-console/test/support/instance.ts#invite-owner

The browser then opens the invitation page `/invite/<token>` of the console. The
token is the last part of `inviteUrl`.

### Start and stop the instance

Start the instance once for each test file. Call `close` after the tests. `close`
stops the application and closes the database. The example builds the console with
Vite, and it drives the console in Chromium with Playwright:

<<< ../../../examples/custom-console/test/console.browser.test.ts#lifecycle

## How the instance runs the workflows

The instance runs each workflow in the background, on an in-memory engine in place of
DBOS. The engine uses the system clock. So the console sees each run as on a deployed
instance, and the test waits for a result as a person does.

The in-memory engine keeps the rules of Zelkova: the access checks, the steps, the
retries and the logs. It does not test DBOS itself.

## Related pages

- [Build a custom console](./custom-console.md) states the contract that a custom
  console follows.
- [The console](../concepts/console.md) explains the settings `console.enabled` and
  `console.root`.
- [File contexts](../concepts/file-contexts.md) explains `fakeFileContext`, an
  in-memory file context for a workflow test.
