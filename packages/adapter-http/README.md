# @zelkovajs/adapter-http

The HTTP API database adapter of Zelkova, a framework for AI agent workflows. The
adapter connects a data context to a REST API. It sends only the named requests in
its `operations`, so a workflow or a model cannot send a request of its own. It
calls the API with `fetch`.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Install

    npm install @zelkovajs/adapter-http @zelkovajs/adapter-kit

The package needs `@zelkovajs/adapter-kit` as a peer dependency. Install the version
of `@zelkovajs/core` in the project.

## Example

Register `HttpApiAdapter.configure(config)` in the `adapters` of the application
module. Each input field goes to one place: the path, `query` or `body`. A caller
cannot change a field of `fixedQuery`.

```ts
import { z } from 'zod';
import { HttpApiAdapter } from '@zelkovajs/adapter-http';
import type { HttpOperations } from '@zelkovajs/adapter-http';

const webAnalytics = {
  visitsCount: {
    method: 'GET',
    path: '/v1/query/web-analytics/visits/count',
    input: z.object({ from: z.string(), to: z.string() }),
    query: ['from', 'to'],
    fixedQuery: { projectId: 'prj_example' },
    effect: 'read',
  },
} satisfies HttpOperations;

const adapters = {
  analytics: HttpApiAdapter.configure({
    baseUrl: 'https://api.vercel.com',
    credentials: 'vercel',
    operations: webAnalytics,
  }),
};
```

The stored secret `connection.vercel` holds the token. The adapter sends it as
`Authorization: Bearer <token>`.

## The command line login

Some APIs accept only a short-lived OAuth access token. For such an API, set
`oauth: { tokenUrl }` in the configuration. The command `zelkova-http login` gets the
first refresh token:

    npx @zelkovajs/adapter-http login --client client.json \
      --authorize-url <authorize URL> --token-url <token URL> --scope <scope>

The command writes the secret JSON to its standard output. Store that JSON as the
secret of the connection.

The guide "Read an HTTP API" states each field, the credential forms and the errors:
<https://zelkovajs.com/guides/http-api>.

## License

Apache-2.0
