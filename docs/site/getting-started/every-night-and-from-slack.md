# Every night, and from Slack

This page runs the report in two more ways. A schedule starts it each night at 02:00
in Seoul, as a service account. A person also asks for it in a Slack thread, and
presses a button to start it. The report approver approves the report with a button
in the same thread.

The code comes from the example project
[`examples/monthly-sales-report`](https://github.com/zelkovajs/zelkova/tree/staging/examples/monthly-sales-report).
Do [From an AI assistant](./from-an-ai-assistant.md) before this page.

## 1. Make the month optional

A schedule gives the same input to each run, but the report needs the current month.
So version 4 of the workflow makes `month` optional. Without a month, the run uses the
current month in the time zone of the region:

<<< ../../../examples/monthly-sales-report/src/workflows/monthly-sales-report.workflow.ts#workflow

- The step `month` saves the month. A replay of the run then uses the same month.
- The new input `sendReminders` has the default `true`. With `false`, the model gets
  only `lookup_customer`.
- The workflow had `version: 4`, because its steps changed. The example now has
  `version: 7`. [Safe with real data](./safe-with-real-data.md) adds the self-hosted
  model, and [Automate a website](../guides/browser-adapter.md) adds the supplier
  report. Version 7 adds the [sections](../concepts/workflows-and-runs.md#sections).

A nightly run must not offer `send_invoice_reminder` to the model. Only the starter
of a run approves an action of the model, and a service account cannot answer. So the
run waits until its timeout. The schedule therefore sets `sendReminders` to `false`.

## 2. Give the model to both roles

The chat session manager calls a model for each chat message. By default, it uses the
model of `llm.defaultModel`, here `default`. A person needs `model:default` to chat,
so both roles hold it:

<<< ../../../examples/monthly-sales-report/src/roles.ts

Leave out `model:private` until you do [Safe with real data](./safe-with-real-data.md).

## 3. Test the schedule

The testing module creates a schedule with `schedules.create`. `clock.advance` then
fires it with the test clock, so the test does not wait for 02:00:

<<< ../../../examples/monthly-sales-report/test/monthly-sales-report.test.ts#schedule-test

[Testing](../guides/testing.md) explains the test clock.

## 4. Create the service account and the schedule

Do these steps in the console as an administrator:

1. Open **People**, and create the service account `nightly-reports` with the role
   `sales-analyst`. [The console](../concepts/console.md#service-accounts) states the
   steps.
2. Open **Schedules**, and create the schedule `nightly-kr-report`. Choose the
   workflow `monthly-sales-report`, the cron expression `0 2 * * *` and the time zone
   `Asia/Seoul`.
3. Choose `nightly-reports` in **Run as**.
4. Type `kr` in the input `region`. Clear the ticked box `sendReminders`, and leave `month`
   empty.

To see a run at once, open the row menu of the schedule. Then select **Fire now**. The run acts as
`nightly-reports`, and it waits for the report approver.
[Run a workflow on a schedule](../guides/schedules.md) states each rule of a schedule.

## 5. Connect Slack

Do the steps of [Connect Slack](../guides/slack.md):

1. Create the Slack app from its manifest, and install it in your workspace.
2. Add the chat service on the page **Chat services** of the console.
3. Run the adapter in the instance with the setting `chat.adapters`. Put the two Slack
   tokens on the page **Secrets**. A separate adapter service is also possible.
4. Add the app to a channel, for example `#sales`.

## 6. Link the Slack accounts

Each Slack user needs a link to a Zelkova account:

1. Alice sends `hello` to the bot. The bot replies with a link.
2. Alice opens the link, signs in to Zelkova and confirms the link. The page shows a
   six-digit code.
3. Alice sends the code to the bot.

Bob does the same steps. [Link a chat account](../concepts/identity-and-roles.md#link-a-chat-account)
states the rules of a link.

## 7. Ask for the report in a thread

Alice writes in `#sales`: `@zelkova November sales for Korea`.

1. The bot replies in the thread. It proposes `monthly-sales-report` with the month
   `2026-11` and the region `kr`.
2. Alice presses **Start**. One run starts.
3. The model writes the draft. The question of the report approver then arrives in
   the same thread, with the buttons **Yes** and **No**.
4. Bob presses **Yes**. The result arrives in the thread.

Alice cannot approve her own report. If she presses **Yes**, the bot replies that she
cannot answer the question. A second press of **Start** starts no second run.
[Chat](../concepts/chat.md) states each rule of a chat conversation.

## The automated test of the scenario

`test/chat-scenario.test.ts` of the example runs this page as a test. It starts the
application module with `startTestInstance`. A chat service adapter of the adapter kit connects
a chat platform in memory, not Slack. The test also checks that a revoked adapter
registration stops the adapter. [Write a chat service adapter](../guides/chat-service-adapter.md)
explains the adapter kit.
