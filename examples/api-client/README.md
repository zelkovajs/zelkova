# Example: a program that calls workflows through the HTTP API

This example shows a program that uses the workflows of an instance as an API. The
program runs in Node.js. It signs in, starts a run, follows the run to a wait,
answers the wait as a second person and reads the result.
`docs/site/concepts/workflows-as-apis.md` explains the concept.

## Files

| File | What it holds |
| --- | --- |
| `src/workflows/expense-approval.workflow.ts` | A workflow that asks an approver to approve an expense |
| `src/workflows/expense-policy.workflow.ts` | A workflow for approvers. It declares the permission `expenses:approve` |
| `src/roles.ts` | The roles `requester` and `approver` |
| `src/client.ts` | The client. It uses the session cookie and the types from `@zelkovajs/core/contracts` |
| `test/client.test.ts` | The test. It starts the application with `startTestInstance` from `@zelkovajs/core/testing`, and calls it with the client |
| `src/main.ts`, `zelkova.config.ts` | The entry file and the configuration of `zelkova dev` |

## Run the test

Run this command at the root of the repository:

    pnpm exec vitest run examples/api-client

The test needs no database server and no model. It uses an embedded PostgreSQL.
