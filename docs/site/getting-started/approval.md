# Add an approval

This page adds a second person to a workflow. One person starts a run, and the run
waits. A different person approves it, and then the run saves a file. The code comes
from the example project
[`examples/monthly-sales-report`](https://github.com/zelkovajs/zelkova/tree/staging/examples/monthly-sales-report).

Do [the first run](./first-run.md) before this page. Then add the parts below to your
project, and start the instance again. The owner of the first run invites the two
people.

## 1. Declare two roles

One role starts the workflow, and a second role approves the result:

<<< ../../../examples/monthly-sales-report/src/roles.ts

The example roles also hold the permissions of later pages. Leave out `crm:remind` and
`model:private` until you do those pages. A role that names an unknown
permission stops the instance at startup.

The run acts with the permissions of the person who started it. So the role
`sales-analyst` also grants `reports:write`, the permission that saves the file. The
approver needs only `reports:approve`.

## 2. Add a file context and an action tool

A file context gives the tools access to files. Each path below `monthly/` goes to the
storage adapter `reports-store`:

<<< ../../../examples/monthly-sales-report/src/contexts/reports.context.ts#reports

`fromOperation` makes a tool from each operation. `reports.put` writes a file, so
`save_report` is an action tool:

<<< ../../../examples/monthly-sales-report/src/tools/index.ts

Put the context in `contexts` of the application module. Put a storage adapter in
`adapters` with the name `reports-store`. The example uses the file system adapter
for local development:

<<< ../../../examples/monthly-sales-report/src/app.module.ts#file-system

The setting `app.reports.mount` names the directory of the files. The example sets it
in `zelkova.config.ts`:

<<< ../../../examples/monthly-sales-report/zelkova.config.ts

Create the directory before you start the instance. [File contexts](../concepts/file-contexts.md) also
shows the Google Drive adapter.

## 3. Wait for the approval

`ctx.waitForInput` stops the run and asks a question. The option `from` names the
permission of the person who can answer. `excludeStarter: true` stops the starter from
approving the own run:

<<< ../../../examples/monthly-sales-report/src/workflows/monthly-sales-report.workflow.ts#workflow

- `answerPermissions` declares `reports:approve`, so a role can grant it.
- The wait fails the run with `timeout` if nobody answers within 3 days.
- The step `save-report` runs only after the approval.
- The workflow of this page had `version: 2`, because the wait and the step were new.
  The example now has `version: 7`. [From an AI assistant](./from-an-ai-assistant.md)
  offers tools to the model, and [Every night, and from Slack](./every-night-and-from-slack.md)
  makes the month optional. [Safe with real data](./safe-with-real-data.md) adds the
  self-hosted model, and [Automate a website](../guides/browser-adapter.md) adds the
  supplier report. Version 7 adds the [sections](../concepts/workflows-and-runs.md#sections)
  of the diagram. Leave out those changes until you do those pages.

[Workflows and runs](../concepts/workflows-and-runs.md#waits) explains each option of
a wait.

## 4. Test the approval

The test starts the run as Alice, and answers as Bob. `fakeFileContext` keeps the
files in memory, and the test reads the file back:

<<< ../../../examples/monthly-sales-report/test/monthly-sales-report.test.ts#approval-test

[Testing](../guides/testing.md#test-a-run-that-waits) explains `answer`, `cancel`,
`restart` and the fake clock.

## 5. Invite the two people

Start the instance, and sign in as the owner. Then do these steps on the People page:

1. Open **People** in the sidebar.
2. Invite Alice with the system role `member`. Copy her invitation URL.
3. Invite Bob with the system role `member`. Copy his invitation URL.
4. In the row of Alice, select `sales-analyst`, and click **Assign**.
5. In the row of Bob, select `report-approver`, and click **Assign**.
6. Give each person the invitation URL. Each person opens it and sets a password.

[Identity and roles](../concepts/identity-and-roles.md#invite-a-person-in-the-console)
explains each step.

::: tip
A browser keeps one session for each site. Use a private window or a different browser
profile for each person.
:::

## 6. Start, approve and find the file

1. As Alice, start `monthly-sales-report` from the Workflows page.
2. The run page shows the status `waiting` and the question. Alice sees no answer form.
3. As Bob, open **Inbox**. Click **Answer** on the run.
4. Select the box `approve`, and click **Send the answer**.
5. As Alice, open the run page again. The status is `succeeded`, and the result holds
   the path of the file.

The file is `monthly/kr/2026-11.md` below the directory of `app.reports.mount`, for the
month `2026-11` and the region `kr`. The workflow `read-report` reads the file back
through the same file context.

Bob cannot start `monthly-sales-report`, because his role does not grant
`reports:run`. The Workflows page does not show it to him.

## Next steps

- [The console](../concepts/console.md#answer-a-question) explains the Inbox and the
  answer form.
- [Write an action tool](../guides/action-tools.md) explains the effect of a tool and
  `repeatSafe`.
