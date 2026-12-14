# @zelkovajs/adapter-kit

The adapter kit of Zelkova, a framework for AI agent workflows. Each Zelkova adapter
builds on this package. It holds the contracts of a database, storage and model
adapter, and the library of a chat service adapter. It has no dependency on
`@zelkovajs/core`.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Install

    npm install @zelkovajs/adapter-kit

In an adapter package, put `@zelkovajs/adapter-kit` in `peerDependencies`. The
application then installs the kit with the version of its `@zelkovajs/core`. A second
copy of the kit breaks the `ZelkovaError` checks and the decorators.

## Entry points

| Entry point | What it holds |
| --- | --- |
| `@zelkovajs/adapter-kit/contracts` | The interfaces, the decorators and `ZelkovaError` for a database, storage and model adapter. It also holds the contracts of a key provider and a secret store |
| `@zelkovajs/adapter-kit` | `ConversationalAdapter`, the base class of a chat service adapter, such as the Slack adapter |
| `@zelkovajs/adapter-kit/testing` | Fakes for a test: `fakeKeyProvider`, `fakeSecretStore` and `fakeZelkova` |

## Example

This data adapter lists one operation. A data context can call only the operations
that `operations()` returns.

```ts
import { z } from 'zod';
import { DatabaseAdapter, ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext, AdapterOperation, ConfiguredAdapter, DataAdapter } from '@zelkovajs/adapter-kit/contracts';

const OPERATIONS = {
  echo: { input: z.object({ text: z.string() }), effect: 'read' },
} satisfies Record<string, AdapterOperation>;

@DatabaseAdapter({ kind: 'echo' })
export class EchoAdapter implements DataAdapter {
  declare static configure: (config: object) => ConfiguredAdapter;

  async open(_credential: string | null): Promise<void> {}

  async close(): Promise<void> {}

  operations(): Readonly<Record<string, AdapterOperation>> {
    return OPERATIONS;
  }

  async execute(operation: string, input: unknown, _ctx: AdapterCallContext): Promise<unknown> {
    if (operation !== 'echo') throw new ZelkovaError('internal', `The adapter does not list "${operation}".`, { operation });
    const parsed = OPERATIONS.echo.input.safeParse(input);
    if (!parsed.success) throw new ZelkovaError('invalid_input', 'The input is not valid.', { operation });
    return parsed.data.text;
  }
}
```

The guide "Write an adapter" states the lifecycle, the errors, the call context and
the conformance suites: <https://zelkovajs.com/guides/write-an-adapter>. The guide
"Write a chat service adapter" states the chat part:
<https://zelkovajs.com/guides/chat-service-adapter>.

## License

Apache-2.0
