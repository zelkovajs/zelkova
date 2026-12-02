# Example: adapters of your own

This example is a package with three adapters of its own. All three reach one
example service with an HTTP API. The service has a key-value store, a file store
and a model.

The page "Write an adapter" of the documentation website explains each file. It
imports its code samples from this directory:
<https://kontextmachine.github.io/zelkova/guides/write-an-adapter>.

## Files

| File | What it holds |
| --- | --- |
| `src/service.ts` | The HTTP client of the service, and the map from a failed reply to a Zelkova error |
| `src/key-value.adapter.ts` | `KeyValueAdapter`, a data adapter with `@DatabaseAdapter` |
| `src/file-store.adapter.ts` | `FileStoreAdapter`, a storage adapter with `@StorageAdapter` |
| `src/model.adapter.ts` | `ExampleModel`, a model adapter with `@ModelAdapterKind` |
| `src/index.ts` | The entry of the package |
| `app/app.module.ts` | An application module that registers the three adapters |
| `test/adapters.test.ts` | The test. It runs each adapter against its conformance suite, and runs the startup checks on the application module |
| `test/support/fake-service.ts` | An in-process fake of the service. No test calls a real service |

## Commands

Run these commands at the root of the repository:

    pnpm vitest run examples/custom-adapter      # the conformance suites
    pnpm --filter custom-adapter run typecheck
    pnpm --filter custom-adapter run build       # writes dist/
