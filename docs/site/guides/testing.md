# Testing

The entry point `@zelkovajs/core/testing` holds two tools for tests. Each tool
starts a real Zelkova application in the test process, on a new embedded PostgreSQL.
A test needs no database server and no model.

| Tool | Use it for |
| --- | --- |
| `createTestingModule` | A test of workflows, tools and contexts. The test starts each run, and the test moves the clock. The module starts no web server |
| `startTestInstance` | A test through HTTP, for example a browser test of a custom console or a test of an MCP client. The instance serves the console and the API on a local URL |

Both tools allow each registered model, as `zelkova dev` does. A model call still
checks the permission `model:<name>` of the caller. So a `TestCaller` that calls a
model needs that permission.

Both tools need the package `@electric-sql/pglite` in the dev dependencies of the
project. Both tools run under Vitest with the SWC transform `unplugin-swc`, because
the default transform drops the decorator metadata of the application classes.

## Test a run that waits

`createTestingModule` starts the application with the workflows of the test. A test
calls `start`, and `start` returns when each run waits, ends or needs time. Nothing
runs in the background, so the status of a run is always current.

This workflow waits for an answer from a manager. A test caller gets a permission
only if a workflow, an operation or a model declares it. So the workflow declares
`expenses:approve` in `answerPermissions`:

<<< ../../../packages/core/test/testing/waits.test.ts#approval-workflow

### Answer as a different caller

A `TestCaller` describes an account: its permissions, and how it arrives. Give the
same `name` again to act as the same account. This test starts the run as Alice, and
answers it as Bob:

<<< ../../../packages/core/test/testing/waits.test.ts#answer-as-another-caller

These are the members of a test run for a wait:

| Member | What it does |
| --- | --- |
| `wait` | The open wait of a waiting run, as the starter sees it: `id`, `name`, `question`, `answerSchema`, `timeoutAt` and `mayAnswer`. `undefined` when the run does not wait |
| `answer(value, { as })` | Answers the open wait, and then drives the runs. The default caller is the starter of the run |
| `cancel({ as })` | Cancels the run, and then drives the runs. The default caller is the starter of the run |
| `restart()` | Acts as a crash of the instance. A waiting run then waits again at the same wait |

`answer` and `cancel` use the real rules of the run service. A caller who may not
answer gets `permission_denied`, and the run still waits. An answer that does not
match the schema gets `invalid_input`.

### Cancel a run

The starter or an administrator can cancel a run:

<<< ../../../packages/core/test/testing/waits.test.ts#cancel

### Time out a wait

Time passes only when the test calls `clock.advance`. The advance fires each timeout
up to the new time, with no real delay. A wait without a `default` then fails the
run with `timeout`:

<<< ../../../packages/core/test/testing/waits.test.ts#timeout

## Test a model call that needs an approval

A scripted model returns tool calls in place of a real model. A call to an action
tool waits for the approval of a person, as in production. The
[model tools guide](./model-tools.md#when-a-person-must-approve) states the rules.

This testing module gives a fake `crm` context and a scripted model. The model calls
`lookup_customer`, then `send_invoice`, and then answers with text:

<<< ../../../packages/core/test/testing/approvals.test.ts#testing-module

### Approve the call

`approve` answers the open approval wait, and then drives the runs. The default
caller is the starter of the run. `toolCalls` shows each call of the model with
`byModel: true`:

<<< ../../../packages/core/test/testing/approvals.test.ts#approve

### Decline the call

`decline` takes an optional note. The tool does not run. The model gets the error
`approval_refused`, with the note as the message, and the run continues:

<<< ../../../packages/core/test/testing/approvals.test.ts#decline

### Approve as a different caller

The workflow `invoice-customer` takes its approvals from the permission
`invoices:approve`. So the starter cannot approve, and Bob can:

<<< ../../../packages/core/test/testing/approvals.test.ts#approve-as

These are the members for an approval:

| Member | What it does |
| --- | --- |
| `approve({ as })` | Answers the open approval wait with `{ approve: true }`, and then drives the runs. The default caller is the starter |
| `decline(note, { as })` | Answers the open approval wait with `{ approve: false, note }`, and then drives the runs. The default caller is the starter |
| `toolCalls(run)` | Each tool call of the run: `tool`, `input`, `byModel` and `outcome`. `outcome` is `ok` or the error code. A call that waits for its approval is not in the list until a person answers |

`approve` and `decline` use the real approval rule:

- A caller who arrives with `via: 'grant'` or `via: 'service-credentials'` gets
  `permission_denied`, because only a person can approve.
- A caller who does not match the rule of the wait also gets `permission_denied`.
  The message names the wait.
- A run that has no open approval wait gets `conflict`. For a different wait, use
  `answer`.

After an error, the run still waits.

## Test a schedule

`schedules.create` creates a schedule through the admin schedule API. It takes the
input of `POST /v1/admin/schedules`, but `runAs` is a `TestCaller`. The default
`runAs` is the `caller` option, as for `start`. The
[schedules guide](./schedules.md) states the fields.

Then `clock.advance` fires the schedule. The run of each due time moves before
`advance` returns. The `request` log entry of the run holds the run ID, and its
`meta` holds `trigger: 'schedule'` and the `scheduleId`. `run(id)` then gives the
test run:

<<< ../../../packages/core/test/testing/testing-module.test.ts#create-schedule

`schedules.create` uses the real checks of the admin API. If `runAs` may not start
the workflow, it fails with `permission_denied`. If the input does not match the
schema of the workflow, it fails with `invalid_input`.

The testing module sets `scheduler.tick` and `scheduler.missedGrace` to `1h`. If you
change `scheduler.tick` with the `config` option, change `scheduler.missedGrace` too.
Otherwise the scheduler skips each due time that is older than the grace.

The testing module also sets `store.retention.interval` to `1d`. The retention job runs
on the test clock, so a shorter interval makes a long `clock.advance` slow.

## Test a model budget

A budget applies only to a model with a price, and `scriptedLlm` reports zero tokens.
So give the model a price with the option `prices`:

<<< ../../../packages/core/test/llm/budgets.test.ts#budget-module

`budgets.set` sets a budget through the admin budget API, as the administrator of the
test. A `TestCaller` as `target` becomes its account ID. The budget check refuses a
total at or over its limit, so a limit of 0 refuses the next call:

<<< ../../../packages/core/test/llm/budgets.test.ts#budget-test

`limitUsd: null` removes the budget. [Model budgets and usage](../concepts/model-budgets.md)
states the scopes and the targets.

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
| `consoleRoot` | The directory of the console files. A relative path starts at `cwd`. The directory must hold `index.html`, and startup does not check `console.root`. `null` serves no console. Without the option, the settings `console.enabled` and `console.root` decide |
| `env` | The `ZELKOVA__` variables of the instance, for example `ZELKOVA__SERVER__ALLOWED_ORIGINS`. The instance does not read `process.env` |
| `clientMetadataDocuments` | More Client ID Metadata Documents of OAuth clients. The section [Get an access token for an OAuth client](#get-an-access-token-for-an-oauth-client) states the rules |
| `masterKeyProvider` | The key provider of the system store, for example the provider of `@zelkovajs/key-gcp-kms` on a fake KMS. The default is the `env` provider with a new random key |
| `secretStore` | The secret store of the instance. The default is `fakeSecretStore()` of `@zelkovajs/adapter-kit/testing` with no values. Put a value in the fake with `set`, and then set its reference with `PUT /v1/admin/secrets/<name>`. The instance does not read `process.env` for a secret |
| `browserWorker` | The browser worker of the browser adapters, for example `startTestWorker()`. The instance sets `browser.workerUrl` and the worker secret from it. The section [Test a browser adapter](#test-a-browser-adapter) states the steps |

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

## Get an access token for an OAuth client

An MCP client gets an access token through OAuth. A test can do the same flow
against a test instance. The test reads no network outside the instance.

The OAuth server finds each client through its Client ID Metadata Document. In a
test, the instance serves these documents in process. The instance always serves the
document of a test client. Its client ID is in `TEST_CLIENT_ID` and in the property
`clientId`: `https://clients.zelkova.test/test-client.json`.

### Make an account that can sign in

The flow signs in with an email and a password. So the account must exist and have
a password. An owner or an administrator also needs a second factor, and the flow
gives none. So the test starts the instance with the variable
`ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS=false` in `env`. A member needs no change.
This function invites an owner, and accepts the invitation:

<<< ../../../packages/core/test/testing/oauth.test.ts#active-owner

### Request the token

`accessToken` does the authorization request with PKCE, the sign-in, the consent and
the token request. The account accepts the consent with each permission ticked. So
the client grant follows the roles of the account:

<<< ../../../packages/core/test/testing/oauth.test.ts#access-token

These are the options of `accessToken`:

| Option | What it does |
| --- | --- |
| `email` | The email of an active account |
| `password` | The password of the account |
| `resource` | `mcp` for a token for `<url>/mcp`, or `v1` for a token for `<url>/v1`. The default is `mcp` |
| `clientId` | The client ID. The default is `TEST_CLIENT_ID` |

The result holds `accessToken`, `refreshToken`, `expiresIn`, `scope` and `resource`.
Send the access token in the header `Authorization: Bearer <accessToken>`. If a step
fails, the error names the step, for example `sign-in`.

### Add a different client

The option `clientMetadataDocuments` of `startTestInstance` adds more documents. Each
`client_id` must be an HTTPS URL on a host under `.test`, for example
`https://clients.zelkova.test/my-client.json`. Otherwise `startTestInstance` fails
with `invalid_input`.

The instance refuses a client ID on each other host. A client ID on
`http://localhost` also fails, because the OAuth server accepts only an HTTPS client
ID.

## Test a browser adapter

A [browser adapter](./browser-adapter.md) runs Playwright scripts on a website. A test
never reaches the real website. The entry point `@zelkovajs/adapter-browser/testing`
gives two helpers:

| Helper | What it does |
| --- | --- |
| `startFakeSite({ pages, login, port, refreshCookie })` | Starts a small HTTP site on `127.0.0.1`. It has a login form, an optional one-time code, a cookie session, pages and files to download |
| `startTestWorker()` | Starts a local browser worker with the Chromium of `playwright-core`. It needs no container. Its result holds the URL, the secret and the filter proxy of the worker |

Each helper has a `close` function. After `close`, no process and no open port of the
helper stays. If the test process ends before `close`, the worker of `startTestWorker`
stops too. `startTestWorker` needs the Chromium build of `playwright-core` 1.65 on the
computer. To get it, run `npx playwright-core@1.65 install chromium` once. In a pnpm
project, `npx` does not find the command, so run
`pnpm dlx playwright-core@1.65 install chromium`.

### Start a fake site

The site always has the page `/`. Each other page comes from `pages`. A string is the
HTML of the page body, and an object with `body` and `fileName` is a download. Each
page of a logged-in visitor has the link `#logout`, so the session check can look for
it. A visitor with no session goes to the login form `/login`:

<<< ../../../packages/adapter-browser/test/testing.test.ts#fake-site

These are the members of the site:

| Member | What it does |
| --- | --- |
| `origin` | The origin of the site, for example `http://127.0.0.1:41234`. Give it to `origins` of the adapter |
| `loginUrl` | The login form: `<origin>/login` |
| `newSession()` | Gives a new valid session as a Playwright `storageState`. It needs no browser |
| `endSessions()` | Ends each session of the site. The next session check then fails |
| `close()` | Stops the site |

The login form has the fields `#username` and `#password`, and the button `#submit`.
With `login.code`, the site then asks for the one-time code in the field `#code`.
Without `login`, the user name is `user` and the password is `password`. The site
takes a free port of `127.0.0.1`. Give `port` for a fixed port, for example a fake
site that a person opens in a manual test.

Some sites give a new session cookie on each page. With `refreshCookie: true`, the
fake site does the same, and the old cookie stays valid. A test can then check that a
run saves the new cookie in the session of the connection.

The adapter of these examples reads the orders and downloads the report:

<<< ../../../packages/adapter-browser/test/testing.test.ts#adapter

### Start the worker and the instance

Start the site and the worker first. Then give the worker to `startTestInstance` with
the option `browserWorker`. The application module of the test names the origin of
the site:

<<< ../../../packages/adapter-browser/test/testing.test.ts#start

A new connection has no session. `instance.browser.seed` sets the owner and the
session with no check on the worker. The status becomes `active`. The owner must be an
active person:

<<< ../../../packages/adapter-browser/test/testing.test.ts#seed

A run of a workflow then calls the operations on the worker against the fake site.

### Test a re-login wait

`expireSession` replaces the stored session with an empty session. So the next
session check fails, and the run waits for a login. `completeLogin` saves the last
seeded session as a login of the owner. The run then continues:

<<< ../../../packages/adapter-browser/test/testing.test.ts#relogin

These are the members of `instance.browser`:

| Member | What it does |
| --- | --- |
| `seed(name, { owner, state })` | Sets the owner and the session with no check on the worker. The status becomes `active`. Without `owner`, the owner does not change. A new owner also becomes the account of the scheduled session check |
| `expireSession(name)` | Replaces the session with an empty session. The status does not change until the next session check fails |
| `completeLogin(name, { state, as })` | Saves the state, or the last seeded state, with no check on the worker, as a login does. The status becomes `active`, and each re-login wait of the connection gets its answer. `as` is the account ID of the person. The default is the owner |

To test a site that ended the session, call `site.endSessions()`. Then give a new
session to `completeLogin` with `{ state: site.newSession() }`.

### Close the helpers

Close the instance first. The instance closes its connection to the worker. Then close
the worker and the site:

<<< ../../../packages/adapter-browser/test/testing.test.ts#close

### Test a workflow with no browser

A workflow test does not always need the website. Give `createTestingModule` a
`fakeContext` in place of the data context of the browser adapter. The test then
needs no worker and no Chromium:

<<< ../../../packages/adapter-browser/test/testing.test.ts#fake-context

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
