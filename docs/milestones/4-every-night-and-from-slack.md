# Milestone 4: every night, and from Slack, by hand

This checklist runs the milestone 4 scenario against a real instance, a real
PostgreSQL server, a real model and a real Slack workspace. The source of the scenario
is `WHITEPAPER.md`, section Milestones, part "4. Every night, and from Slack". The
automated form of the same scenario is
`examples/monthly-sales-report/test/chat-scenario.test.ts`. That test uses a chat
platform in memory, not Slack.

A person does each step. Record the result as a comment on issue #401.

The scenario has three people. Each person uses a separate browser session:

| Person | Email | Role | Does |
| --- | --- | --- | --- |
| The owner | `owner@example.com` | the system role `owner` | creates the service account, the schedule and the adapter registration |
| Alice | `alice@example.com` | `sales-analyst` | asks for the report in a Slack thread |
| Bob | `bob@example.com` | `report-approver` | approves the report with a Slack button |

Use a different browser profile or a private window for each person. A browser keeps
one session cookie for each site, so two people in one window sign out each other.

## What you need

- Node.js 24 and pnpm 11.
- Docker. The checklist starts a local PostgreSQL 17 server in a container. Do not use
  a cloud database.
- An Anthropic API key that can use the model in `app.model` of
  `examples/monthly-sales-report/zelkova.config.ts`.
- A free Slack workspace that you own, with two Slack users: Alice and Bob. Do not use
  a workspace of your company.
- `curl` and `jq`.

The Slack adapter connects to Slack in Socket Mode. So Slack needs no public URL of the
instance. The browser of each person must reach `server.publicUrl` of the instance,
because the link page and the console are there.

If the instance runs on a remote computer, open an SSH tunnel from the computer with
the browser: `ssh -N -L 8080:127.0.0.1:8080 <user>@<remote computer>`. If you cannot use
SSH, serve port 8080 on a private network, for example with `tailscale serve`. Then set
`ZELKOVA__SERVER__PUBLIC_URL` to that URL before you start the instance.

Since milestone 5, the example drafts each report with the self-hosted model `private`.
So start Ollama before the instance. Step 3 of `docs/milestones/5-safe-with-real-data.md`
states the commands.

Since milestone 7, the example depends on `@zelkovajs/adapter-browser`. So
`zelkova dev` also builds and starts a local browser worker in Docker, and it needs
Docker. The first build downloads about 1 GB. Issue #633 tracks a change that starts
no worker for a module without a browser adapter.

## 1. Do steps 1 to 6 of milestone 3

Do steps 1 to 6 of `docs/milestones/3-from-an-ai-assistant.md`:

1. Build the workspace.
2. Start PostgreSQL in Docker. Use the container name `zelkova-m4-pg` in place of
   `zelkova-m3-pg`.
3. Start the instance.
4. Sign in as the owner.
5. Store the two secrets, and check the model.
6. Invite Alice and Bob, and assign their roles.

- [ ] The command of the instance prints `"msg":"Zelkova started."` with `"workflows":2`.
- [ ] As Bob, **My account** lists `model:default` in the permissions. The chat
      session manager uses that model for each chat message of Bob.

## 2. Create the Slack app, and start the Slack adapter service

1. Create the Slack app from `packages/adapter-slack/slack-app-manifest.yaml`. Do the
   steps of the section "Create the Slack app" of `docs/site/guides/slack.md`.
2. Write down the bot token (`xoxb-...`), the app-level token (`xapp-...`) and the
   team ID (`T...`).
3. Sign in to the console as the owner, and open **Chat services**.
4. Add a chat service. Use the name `slack`, the provider `slack` and the team ID as
   the tenant. Do not tick **Link by verified email automatically**.
5. Copy the credential (`zka_...`) of the dialog.
6. In Slack, add the app to a channel, for example `#sales`: type `/invite @zelkova`
   in the channel.

Start the service in a third terminal, at the root of the repository:

    export SLACK_BOT_TOKEN=<bot token>
    export SLACK_APP_TOKEN=<app-level token>
    export ZELKOVA_URL=http://localhost:8080
    export ZELKOVA_ADAPTER_CREDENTIAL=<credential of step 5>
    node packages/adapter-slack/dist/main.js

The tokens and the credential give access to your workspace and to the instance. Do
not put them in a file of the repository.

- [ ] The service prints no error, and it keeps running.
- [ ] The row `slack` on the page **Chat services** shows a time in **Last used**.

## 3. Create the service account and the schedule in the console

Do these steps as the owner:

1. Open **People**, and choose **Service accounts** in the filter **Show**.
2. Create the service account `nightly-reports` with the display name
   `Nightly reports` and the role `sales-analyst`.
3. Open **Schedules**, and create a schedule with these values:

   | Field | Value |
   | --- | --- |
   | Name | `nightly-kr-report` |
   | Workflow | `monthly-sales-report` |
   | Timetable | **Repeat (cron)**, `0 2 * * *`, time zone `Asia/Seoul` |
   | Run as | `nightly-reports` |
   | Input | `region` = `kr`. Clear the ticked box `sendReminders`. Leave `month` empty |

- [ ] The row of the schedule shows the next due time at 02:00 in `Asia/Seoul`.
- [ ] The row shows **Runs as** `nightly-reports` and the status **Enabled**.

## 4. Link Alice and Bob with the six-digit code

Do these steps as Alice:

1. In Slack, send `hello` to the bot in a direct message.
2. Open the link of the reply in the browser session of Alice.
3. If the page asks, sign in as Alice. Then confirm the link.
4. Send the six-digit code of the page to the bot.

Do the same steps as Bob, in the Slack account and the browser session of Bob.

- [ ] The first reply holds a link and asks for the six-digit code.
- [ ] After the code, the bot replies `Your chat account is now linked to your Zelkova
      account. Send your request again.`
- [ ] **My account** of Alice lists the Slack link. **My account** of Bob lists it too.
- [ ] A wrong code gets the reply `The code does not match.` and makes no link.

## 5. Alice asks for the report in a channel thread, and presses Start

In `#sales`, Alice writes: `@zelkova November sales for Korea`.

- [ ] The bot replies in the thread of the message. The reply proposes
      `monthly-sales-report` with the month `2026-11` and the region `kr`.
- [ ] The reply has the buttons **Start** and **Cancel**.

Then do these steps as Alice:

1. Press **Start**.
2. At once, stop the Slack adapter service with Ctrl+C.
3. Wait one minute. The model writes the draft in that time.

- [ ] The bot replied in the thread that the run started, with the run ID. Write down
      the run ID.
- [ ] The run page of Alice, `http://localhost:8080/runs/<run ID>`, shows the status
      `waiting`, with the question `Publish the kr report for 2026-11?`.
- [ ] The thread does not show the question yet, because the service does not run.

If the question is in the thread before you stopped the service, the model was fast.
Then start the service again, and do this step again with a new message.

## 6. Restart the Slack adapter service with an item that it did not acknowledge

Start the service again with the command of step 2.

- [ ] The question arrives in the thread after the restart, with the buttons **Yes**
      and **No**.
- [ ] The question is in the thread one time.

## 7. Restart the instance while the run waits for Bob

1. Stop `pnpm run dev` with Ctrl+C.
2. Start it again with `pnpm run dev`.
3. Wait until the Slack adapter service connects again. It retries by itself.

- [ ] The run page of Alice still shows the status `waiting`, with the same question.
- [ ] The question is in the thread still one time. The restart did not post it again.

## 8. Bob approves with a button, and the result arrives in the thread

1. As Alice, press **Yes** on the question.
2. As Bob, press **Yes** on the same question.
3. As Alice, press **Start** on the proposal of step 5 again.

- [ ] After the press of Alice, the bot replies `You cannot answer this question.` The
      run still waits.
- [ ] After the press of Bob, the bot replies `I sent your answer to the run.`
- [ ] The result arrives in the same thread, with the path `monthly/kr/2026-11.md`.
- [ ] The run page shows the status `succeeded` and the trigger `chat`.
- [ ] The second press of **Start** gets the reply `This proposal is not open any more.`
      The runs of Alice show one run of `monthly-sales-report` with the trigger `chat`.
- [ ] `.zelkova/reports/monthly/kr/2026-11.md` holds the draft of the question.

## 9. Check the nightly run

Do one of these as the owner:

- Wait until 02:00 in `Asia/Seoul`. Then open **Schedules**, and click **Firings** in
  the row of `nightly-kr-report`.
- Click **Fire now** in the row of `nightly-kr-report`. Then click **Firings**.

Open the run of the newest firing.

- [ ] The firing has the outcome **Started**, and a link to the run.
- [ ] The run has the trigger `schedule` and the workflow version `4`.
- [ ] The **Logs** page shows the `request` entry of the run with the account of
      `nightly-reports`.
- [ ] The run waits with the question `Publish the kr report for <month>?`. The month is
      the current month in `Asia/Seoul`.
- [ ] The steps show no tool call of `send_invoice_reminder`. The run did not wait for a
      reminder approval.
- [ ] As Bob, **Inbox** shows the run. Approve it. The run succeeds, and no Slack thread
      gets a post for it.

## 10. Check DBOS by hand

SPECS.md, section "Testing module", requires a person to check the behaviour on DBOS
before a milestone ships. The automated tests run the run rules on an engine in
memory, not on DBOS. Use the run ID of step 5.

1. The saved steps. Run this command:

       docker exec zelkova-m4-pg psql -U postgres -d zelkova_dev -c \
         "select function_id, function_name from dbos.operation_outputs where workflow_uuid = '<run ID>' order by function_id"

   - [ ] Each step and each model turn has one row. No name occurs two times.

2. The encryption. DBOS stores only ciphertext of the data of a run. Run this command:

       docker exec zelkova-m4-pg psql -U postgres -d zelkova_dev -c \
         "select count(*) from dbos.operation_outputs where workflow_uuid = '<run ID>' and output like '%Acme%'"

   - [ ] The command prints `0`.
   - [ ] The same check on `dbos.workflow_status` for the column `inputs` prints `0`.

3. The recovery after a crash. Alice asks for the report again in a new thread, and
   presses **Start**. When the question is in the thread, stop the instance with
   `kill -9` on its process. Do not use Ctrl+C. Then start the instance again with
   `pnpm run dev`.

   - [ ] The run still waits for the approval.
   - [ ] The question is in the thread one time.
   - [ ] Bob presses **No**. The run succeeds with the result `{ "status": "rejected" }`.

## 11. Check the leave-out lists

Read the part "Leave out" of each milestone 4 issue. Compare each list with the list of
`WHITEPAPER.md` for milestone 4.

- [ ] Each item of each list is in the whitepaper list, or it names a later milestone
      that the whitepaper names.

## 12. Record the result

Write a comment on issue #401 with these items:

- the date, the commit and the model ID;
- the result of each check above;
- each problem that you found.

## Clean up

1. Stop the Slack adapter service and `pnpm run dev` with Ctrl+C.
2. Revoke the adapter registration `slack` on the page **Chat services**.
3. Delete `cookies.txt`. It holds a session cookie of the owner.
4. Stop and delete the PostgreSQL container: `docker rm -f zelkova-m4-pg`.
5. If you do not need the Slack app, delete it at <https://api.slack.com/apps>.
6. If you do not need the report, delete `.zelkova/reports/monthly`.
