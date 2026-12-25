# From an AI assistant

This page lets a person start the report from an AI assistant, such as Claude Code.
The model of the workflow also gets two tools. It looks up a customer, and it can ask
to send an invoice reminder. The person approves the reminder in the console, and the
report approver approves the report. Then the assistant shows the result.

The code comes from the example project
[`examples/monthly-sales-report`](https://github.com/zelkovajs/zelkova/tree/staging/examples/monthly-sales-report).
Do [Add an approval](./approval.md) before this page.

## 1. Add the customers to the database

The example database has two more tables. `customers` holds the email and the overdue
invoice of each customer. `invoice_reminders` holds each reminder that the model asks
for. A mail job outside Zelkova sends the rows:

<<< ../../../examples/monthly-sales-report/sql/sales.sql

The database user of the `crm-db` adapter needs read access to `customers`. It also
needs `insert` and `update` on `invoice_reminders`, and the sequence of that table:

    grant select on customers to crm_reader;
    grant select, insert, update on invoice_reminders to crm_reader;
    grant usage on sequence invoice_reminders_id_seq to crm_reader;

The statement of the reminder uses `on conflict ... do update`, so it needs `select`
and `update` too.

## 2. Add two operations and two tools

The `crm` context gets a read operation and a write operation. The write operation
adds the account of the run and the idempotency key of the call to the row:

<<< ../../../examples/monthly-sales-report/src/contexts/crm.context.ts#context

Leave out the option `restricted` and the permission `model:private` until you do
[Safe with real data](./safe-with-real-data.md). Your project does not register the
model `private` yet, so the instance does not start with them.

The adapter runs only named, reviewed SQL statements. The idempotency key is unique,
so a repeat of the same call adds no second reminder:

<<< ../../../examples/monthly-sales-report/src/queries/crm.ts

`fromOperation` makes a tool from each operation. `lookup_customer` is a read tool.
`send_invoice_reminder` is an action tool, because its operation writes:

<<< ../../../examples/monthly-sales-report/src/tools/index.ts

## 3. Grant the new permissions

The sales analyst holds `crm:remind`, the permission of the reminder. The analyst also
holds `model:default`, so a run of the analyst can use the model `default`:

<<< ../../../examples/monthly-sales-report/src/roles.ts

A tool call of a model runs with the permissions of the person who started the run.
So a model can never do more than that person.

## 4. Offer the tools to the model

The `tools` field of `llm.generate` names the tools that the model may call:

<<< ../../../examples/monthly-sales-report/src/workflows/monthly-sales-report.workflow.ts#workflow

- A call of `lookup_customer` runs at once.
- A call of `send_invoice_reminder` waits for the approval of a person. By default,
  the starter of the run approves. Only a person in the console can approve.
- The wait `approve` of the report approver stays. So a run can wait twice.
- The workflow had `version: 3`, because the model call now has tools. The example
  now has `version: 7`. [Every night, and from Slack](./every-night-and-from-slack.md)
  makes the month optional, and [Safe with real data](./safe-with-real-data.md) adds
  the self-hosted model. [Automate a website](../guides/browser-adapter.md) adds the
  supplier report. Version 7 adds the [sections](../concepts/workflows-and-runs.md#sections).

[Offer tools to a model](../guides/model-tools.md) explains the tool loop and the
`approval` field.

## 5. Test the tool calls

`scriptedLlm` gives the answers of the model in order. The test approves the reminder
as Alice with `run.approve`, and then answers the report wait as Bob:

<<< ../../../examples/monthly-sales-report/test/monthly-sales-report.test.ts#tool-approval-test

[Testing](../guides/testing.md#test-a-model-call-that-needs-an-approval) explains
`approve` and `decline`.

## 6. Connect Claude Code

The instance serves an MCP server at `<publicUrl>/mcp`. Claude Code must reach that
address. Run this command as Alice. Use the `server.publicUrl` of your instance:

    claude mcp add --transport http --scope user zelkova http://localhost:8080/mcp

Then start Claude Code, and open `/mcp`. Select `zelkova`, and authenticate:

1. Claude Code opens the sign-in page of the instance in your browser.
2. Sign in as Alice.
3. The console opens the page **Connect a client**. Read the name of the client and
   the permissions that it gets.
4. Click **Allow**.

Claude Code then lists `monthly-sales-report` and `read-report` as tools. Bob does not
see `monthly-sales-report`, because his role does not grant `reports:run`.
[Connect an MCP client](../guides/mcp-client.md) states each rule of the MCP server.

## 7. Ask for the report

Ask Claude: "Make the sales report for Korea for November 2026." Claude calls the tool
`monthly-sales-report` with the month `2026-11` and the region `kr`. The run starts,
and Claude gets a task.

1. The model looks up Acme, and asks to send a reminder for its overdue invoice.
2. The task goes to `input_required`. Claude Code shows the link to the run in the
   console. On a remote computer, Claude Code prints the link.
3. Open the link as Alice. Read the question, and approve the reminder.
4. The model writes the draft. The run then waits for Bob.
5. As Bob, open **Inbox**, and approve the report.
6. The task completes. Claude shows the result with the path of the saved report.

Claude cannot approve for you. Claude Code answers the link with `tasks/update`, but
that update only states that you saw the link. The run waits until you decide in the
console.

## 8. Revoke the access of Claude

Open **Connections** in the console as Alice. Click **Revoke** in the row of Claude
Code, and confirm. The next request of Claude Code then gets `401`.
[The console](../concepts/console.md#revoke-the-access-of-a-client) states the steps.

## The automated test of the scenario

`test/mcp-scenario.test.ts` of the example runs this page as a test. It starts the
application module with `startTestInstance`, and it acts as Claude Code and as the
console. It also checks that a model that nobody allowed fails the run with
`model_not_allowed`. [Identity and roles](../concepts/identity-and-roles.md#models)
states how an administrator allows a model.
