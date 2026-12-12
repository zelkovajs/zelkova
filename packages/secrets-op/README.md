# @zelkovajs/secrets-op

The 1Password secret store of Zelkova, a framework for AI agent workflows. The system
store of Zelkova keeps only the name and the reference of each secret. This store
reads each value from a 1Password vault, with a service account. It only reads.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

> The automated tests use a fake 1Password client. A person ran the store against a
> real vault one time, on 2026-12-12, before its first release. The run passed.

## Install

    npm install @zelkovajs/secrets-op @zelkovajs/adapter-kit

The package needs `@zelkovajs/adapter-kit` as a peer dependency. The core imports the
package from the project root, so install it in the project of the application.

## Configuration

Set two environment variables on each instance:

| Variable | Value |
| --- | --- |
| `ZELKOVA_SECRET_STORE` | `1password` |
| `OP_SERVICE_ACCOUNT_TOKEN` | The token of a 1Password service account |

Give the service account the read permission on one vault, and no other permission.
Behind a proxy, set `NODE_USE_ENV_PROXY=1` too.

A reference has the form `op://<vault>/<item>/[section/]<field>`, with names or IDs.
Names match without case. The store refuses a reference with a query, such as
`?attribute=otp`.

## Behaviour

- `read` reads all references in one `secrets.resolveAll` call. `revision` makes one
  `vaults.list` call. `status` makes no call.
- Each attempt of a call has a limit of 10 seconds. A call tries up to 3 times. All
  attempts of one call end within 30 seconds.
- Only a timeout, a network failure and an unavailable service get a retry. A rate limit gets no retry.
- An expired session signs in again once.
- A failed call throws a `ZelkovaError` with `details.source = 'secret-store'`. The code
  is `unauthenticated`, `permission_denied`, `rate_limited`, `source_unavailable`,
  `timeout` or `internal`.
- A missing item or field gives `not_found` for that reference only. Two items with the
  same name give `conflict`.
- No message holds the token.

The package uses `@1password/sdk` 0.6.0 under the MIT licence. The 1Password API and
SDK Terms of Service govern the use of the API.

The documentation site has a guide: <https://zelkovajs.com/guides/1password>.
