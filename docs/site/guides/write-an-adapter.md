# Write an adapter

An adapter connects Zelkova to an outside system. Zelkova ships adapters for
PostgreSQL, REST APIs, a local file system, Google Drive and the Anthropic API. For a
different system, write your own adapter. This guide shows how to write, test,
register and publish one. [Read an HTTP API](./http-api.md) shows the adapter for a
REST API. [Automate a website](./browser-adapter.md) shows the browser adapter for a
website that has no API.

Zelkova has three kinds of adapter:

| Kind | Interface | Decorator | Conformance suite | Stored secret |
| --- | --- | --- | --- | --- |
| Data adapter | `DataAdapter` | `@DatabaseAdapter({ kind })` | `@zelkovajs/core/testing/database` | `connection.<credentials>` |
| Storage adapter | `FileAdapter` | `@StorageAdapter({ kind })` | `@zelkovajs/core/testing/storage` | `connection.<credentials>` |
| Model adapter | `ModelAdapter` | `@ModelAdapterKind({ kind })` | `@zelkovajs/core/testing/model` | `model.<credentials>` |

Import each interface and each decorator from `@zelkovajs/adapter-kit/contracts`. An
adapter does not import `@zelkovajs/core`. The conformance suites are in
`@zelkovajs/core/testing`, so only the tests of an adapter use the core. A data
context uses a data adapter. A file context uses a storage adapter. The LLM provider
uses a model adapter.

## The example project

The example project
[`examples/custom-adapter`](https://github.com/zelkovajs/zelkova/tree/staging/examples/custom-adapter)
holds one adapter of each kind. All three reach one system: an example service with
an HTTP API. The service has a key-value store, a file store and a model.

| File | What it holds |
| --- | --- |
| `src/service.ts` | The HTTP client of the service, and the map from a failed reply to a Zelkova error |
| `src/key-value.adapter.ts` | `KeyValueAdapter`, the data adapter |
| `src/file-store.adapter.ts` | `FileStoreAdapter`, the storage adapter |
| `src/model.adapter.ts` | `ExampleModel`, the model adapter |
| `app/app.module.ts` | An application module that registers the three adapters |
| `test/adapters.test.ts` | The test. It runs each adapter against its conformance suite |
| `test/support/fake-service.ts` | An in-process fake of the service |

Each code sample on this page comes from the example project. The tests of the
repository run the example, so each sample works.

## The lifecycle

Each adapter implements `AdapterLifecycle`: `open(credential)` and `close()`.

- The constructor receives the value that you give to `configure`. Do not connect in
  the constructor.
- `open` receives the value of the stored secret, or `null` if the configuration has
  no `credentials`. Connect here, and check the credential.
- `close` releases each connection. Zelkova calls it before it drops the instance.
- `pendingMigrations()` is optional. It returns the IDs of the migrations that the
  last check found missing in the database. `/readyz` answers `503` while the list is
  not empty.
- `describe()` is optional. It returns `source`, the names and values that state which
  system the adapter reaches. It can also return `statements`, the text that each
  operation sends. Do not connect in `describe`, because Zelkova also calls it before
  `open`. The console shows each value, so do not return a credential.
- `grants({ signal })` is optional. It reads from the source what the account of the
  adapter can access there. Each item has a `name`, a list of `rights` and an optional
  `note`. Zelkova waits at most 5 seconds for it.

The [page of the data source](../concepts/console.md#the-page-of-a-data-source) in the
console shows the results of `describe` and `grants`.

The application gives the secret name in the `credentials` field of the configuration.
Zelkova reads the secret, and gives its value to `open`. The adapter never reads the
secret store itself. [Secrets and connections](../concepts/secrets-and-connections.md)
states how an administrator stores a secret.

Zelkova does not give a new credential to an open instance. When a secret changes, it
makes a new instance and calls `open` on it. Then it calls `close` on the old
instance. [Secrets and connections](../concepts/secrets-and-connections.md) states
when a new secret takes effect.

The adapters of the example open a client of the service. The client sends one
request to check the API key:

<<< ../../../examples/custom-adapter/src/service.ts#open

If `open` fails, throw a `ZelkovaError` with the code `source_unavailable`. The
instance still starts. The adapter is unavailable, and the instance prints a line for
it.

The startup of a data, storage or model adapter waits at most 5 seconds for `open`. If
`open` takes more time, the instance starts without the adapter. The adapter is then
unavailable until `open` ends, and the instance prints a warning line for it.

After the `open` of a model adapter fails, the instance tries `open` again. It waits 1
second before the first retry, and it doubles the wait up to 60 seconds. No retry starts
while an `open` runs. So give `open` a time limit of its own. The shipped model adapters
end `open` within 30 seconds.

## Errors

An adapter throws only `ZelkovaError`, from `@zelkovajs/adapter-kit/contracts`. The code of
the error tells Zelkova what to do next. For example, a step retries
`source_unavailable` and `rate_limited`, and it does not retry `invalid_input`.
A step also does not retry a `timeout` from an adapter call, because the call already
waited its full limit. An HTTP `408` reply is not a `timeout`: the server stopped the
request early. So map it to `source_unavailable`, and the step retries it.

| Situation in the system | Code | `details` |
| --- | --- | --- |
| The system cannot be reached, is overloaded or fails | `source_unavailable` | `reason`, for example `unreachable` |
| The system answers HTTP `408` | `source_unavailable` | `reason: 'request_timeout'` |
| The system rejects the credential | `source_unavailable` | `reason: 'credential_rejected'` |
| The system limits the rate of calls | `rate_limited` | `retryAfter` in milliseconds, if the system gives it |
| The record does not exist | `not_found` | |
| The call conflicts with the current data | `conflict` | |
| The system refuses the input | `invalid_input` | |
| The signal of the call aborts | `cancelled`, or the reason of the signal | |
| An operation that the adapter does not list | `internal` | |

The example maps each failed reply of the service in one function:

<<< ../../../examples/custom-adapter/src/service.ts#errors

Do not put a credential or an input value in the message of an error. The instance
stores each message with the run. Put the original error in `cause`.

## The call context

Each call receives an `AdapterCallContext` with two fields:

- `signal` aborts when the run stops or the step times out. Give it to each request.
  When it aborts, stop the call.
- `idempotencyKey` is the same for each retry of one step. If the system removes
  duplicate requests by a key, send this key with each request that changes data.

The example client applies both fields to each request:

<<< ../../../examples/custom-adapter/src/service.ts#send

## A data adapter

A data adapter implements `DataAdapter`. It runs only the operations that it lists.
So a workflow or a model cannot send a query of its own to the system.

`operations()` returns each operation with three fields:

| Field | What it holds |
| --- | --- |
| `input` | The zod schema of the input |
| `output` | Optional. The zod schema of the result |
| `effect` | `read` if the operation only reads, `write` if it changes data |

A read tool cannot call a `write` operation. So give each operation the correct effect.

<<< ../../../examples/custom-adapter/src/key-value.adapter.ts#operations

Put `@DatabaseAdapter` on the class. The `kind` names the system, for example
`postgres`. The decorator adds a static `configure` method. TypeScript does not see a
method that a decorator adds, so declare it on the class:

<<< ../../../examples/custom-adapter/src/key-value.adapter.ts#adapter

`execute(operation, input, ctx)` runs one operation. Do these checks first:

1. If the adapter does not list the operation, throw `internal`.
2. If the input fails the schema of the operation, throw `invalid_input`.

Zelkova also checks the input before the call. The adapter checks it again, and the
conformance suite tests this check.

<<< ../../../examples/custom-adapter/src/key-value.adapter.ts#execute

A data context reaches the adapter through `@DataSource('<adapter name>')`:

<<< ../../../examples/custom-adapter/app/app.module.ts#context

## A storage adapter

A storage adapter implements `FileAdapter`, and the class has `@StorageAdapter`. It has
the same lifecycle as a data adapter:

<<< ../../../examples/custom-adapter/src/file-store.adapter.ts#adapter

It has four methods:

| Method | What it does |
| --- | --- |
| `get(path, ctx)` | Returns the file with its body, or `null` if the file does not exist |
| `put(path, body, options, ctx)` | Writes the file, and replaces a file with the same path. `options.contentType` is optional |
| `list(prefix, options, ctx)` | Returns one page of the files below the prefix, and `next` if more files remain. `next` comes back as `options.cursor` |
| `delete(path, ctx)` | Deletes the file. A delete of a missing file succeeds |

Zelkova checks each path before the adapter receives it. A path is relative, uses
`/`, and has no `.` part and no `..` part. [File contexts](../concepts/file-contexts.md)
states all the path checks. If the system keeps no content type, return `null` for
`contentType`.

<<< ../../../examples/custom-adapter/src/file-store.adapter.ts#methods

## A model adapter

A model adapter implements `ModelAdapter`, and the class has `@ModelAdapterKind`. The
`kind` names the vendor, for example `anthropic`. The configuration extends
`ModelConfig`, which adds `credentials`, `price` and `fallbackPrices`:

<<< ../../../examples/custom-adapter/src/model.adapter.ts#config

The adapter has two more members:

- `capabilities` states whether the model supports tools and structured output, and
  the size of its context in tokens. If `structuredOutput` is `false`, do not send
  `responseSchema` to the vendor. The optional field `images` states whether the model
  reads [images](./model-images.md). Without it, the LLM provider refuses an image.
- `complete(request, ctx)` sends one request to the model, and returns the reply, the
  stop reason and the token counts.

If a fallback model of the vendor can answer a call, set `usage.servedBy` to the model
ID that answered. Set `usage.attempts` to the tokens of each attempt, and mark each
attempt of a fallback model with `fallback: true`. The LLM provider then prices each
attempt with the price of its model. Both fields are optional. An adapter without them
works as before.

The runtime runs the tool loop, and the LLM provider runs the retries. So `complete`
sends exactly one request. Do not let the client library of the vendor retry a call.

<<< ../../../examples/custom-adapter/src/model.adapter.ts#adapter

A model adapter maps the errors of the vendor as a data adapter does. It also needs
two more rules:

- If the request is longer than the context of the model, throw `invalid_input` with
  `reason: 'context_too_long'`.
- If the signal aborts with a `ZelkovaError` as its reason, throw that reason.

### Content parts

A message and a reply hold a list of content parts. Each part has one of these types:

| Type | What it holds |
| --- | --- |
| `text` | The text of the message |
| `tool_call` | A call of the model to a tool: an ID, the tool name and the input |
| `tool_result` | The result of a tool call, in a message with the role `tool` |
| `vendor` | A vendor block that only the adapter reads: the vendor name and a JSON value |

Some vendors need a block of the reply again in the next request of the tool loop. An
example is a thinking block. Put such a block in a `vendor` part, with your `kind` as
`vendor`. The runtime saves the part and sends it back in its place. It does not read
the part. Ignore a `vendor` part of a different vendor.

## Register the adapters

Put each adapter in the application module. `configure` takes the configuration of
the adapter:

- Put each data adapter and each storage adapter in `adapters`. The key is the adapter
  name, and a data context or a file context uses this name.
- Put each model adapter in `models`. The key is the model name.

<<< ../../../examples/custom-adapter/app/app.module.ts#module

A configuration value can be a `setting('app.*')`. Then the value comes from
`zelkova.config.ts` or from the environment. [Configuration](./configuration.md)
states how.

The `credentials` value `example` gives these stored secrets:

| Adapter | Stored secret |
| --- | --- |
| `kv` and `files` | `connection.example` |
| `default` | `model.example` |

At startup, Zelkova checks each adapter. It refuses an adapter name or a secret name
that is not valid. It also refuses a class without the decorator of its kind.
`zelkova check` runs the same checks without a database.

## Test with the conformance suite

Each kind of adapter has a conformance suite. The suite registers Vitest tests, so call
it inside a test file. The suites need `vitest` as a dev dependency.

Run each suite against a fake of the system or a local emulator. Never run it against
the real system. The example starts an in-process fake of the service:

<<< ../../../examples/custom-adapter/test/adapters.test.ts#fake

The first argument of each suite makes a new adapter that is not open. The suite opens
the adapter, and closes it after each test.

### The database suite

`databaseAdapterConformance(make, sample)` checks that only listed operations run,
that the adapter checks each input, that errors map to Zelkova errors, and that an
abort stops a call.

<<< ../../../examples/custom-adapter/test/adapters.test.ts#database

| Option | What it gives |
| --- | --- |
| `read` | A listed operation and an input. The call must succeed |
| `missing` | An operation that the adapter does not list, and an input |
| `credential` | The credential that opens the adapter. Default `null` |
| `rejectedCredential` | Optional. A credential that the system rejects |
| `rejectedSession` | Optional, for a browser adapter. `{ make, call }`: a factory of an adapter whose session the site refuses, and a call. The call must fail with `credential_rejected` |
| `invalidInput` | Optional. An input that fails the schema of `read`. By default, the suite tries a few values |
| `slow` | Optional. A call that runs for some seconds. The suite aborts it |
| `errors` | Optional. Calls that fail, and the code of each error |

### The storage suite

`storageAdapterConformance(make, options)` checks put then get, binary files, paged
lists, delete, a missing file and unusual paths. It also checks the abort and the
errors.

<<< ../../../examples/custom-adapter/test/adapters.test.ts#storage

| Option | What it gives |
| --- | --- |
| `credential` | The credential that opens the adapter. Default `null` |
| `rejectedCredential` | Optional. A credential that the system rejects |
| `prefix` | Optional. The prefix of each path that the suite writes. Default `conformance/` |
| `slow` | Optional. A call that runs for some seconds. The suite aborts it |
| `errors` | Optional. Calls that fail, with a name and the code of each error |

The suite deletes each file that it wrote.

### The model suite

`modelAdapterConformance(make, fake)` checks a plain reply, the stop reasons, the
token counts, the response schema, the tool round trip, the error map, the abort and a
bad key. If `capabilities.tools` is `false`, the suite skips the tool round trip.
Without `capabilities.images`, it skips the check of the images.

<<< ../../../examples/custom-adapter/test/adapters.test.ts#model

The second argument is a `ModelAdapterFake`. Write one for your vendor. The suite
tells the fake what to answer next, and reads the requests that the fake received.
For the tool round trip, the fake must answer a `tool_call` reply with the tool calls.
It must also fill `tools`, `toolCalls` and `toolResults` in each request that it
received. If the adapter supports images, the fake must fill `images` too.
The example implements it in
[`test/support/fake-service.ts`](https://github.com/zelkovajs/zelkova/blob/staging/examples/custom-adapter/test/support/fake-service.ts).

## Publish the adapter

Publish the adapter as its own npm package. Give the package `@zelkovajs/adapter-kit`
as a peer dependency. The application lists the kit with the version of its
`@zelkovajs/core`, and the core uses the same copy. A second copy of the kit breaks
`ZelkovaError` checks and the decorators.

The package of the example has these fields:

<<< ../../../examples/custom-adapter/package.json

- `peerDependencies` holds `@zelkovajs/adapter-kit`. The example is a part of the
  Zelkova repository, so it uses `workspace:^`. In your own package, write a version
  range, for example `^0.17.0`. Use the version of `@zelkovajs/core` in the application.
- `devDependencies` holds `@zelkovajs/adapter-kit` for the build. It also holds
  `@zelkovajs/core` and `vitest` for the tests.
- `dependencies` holds the libraries that the adapter imports, for example `zod`.
- `exports` and `files` publish only the built files in `dist`.
- The example has `"private": true`, so npm does not publish it. Remove that field
  in your own package.

The `@zelkovajs` scope holds the packages of the Zelkova project. Publish your adapter
under your own name or scope.

`src/index.ts` exports each adapter and its configuration type:

<<< ../../../examples/custom-adapter/src/index.ts

## Related pages

- [Secrets and connections](../concepts/secrets-and-connections.md) states how to
  store the secret of an adapter.
- [File contexts](../concepts/file-contexts.md) states how a file context uses a
  storage adapter.
- [Testing](./testing.md) explains the testing module.
