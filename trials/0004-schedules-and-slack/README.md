# Trial 0004: schedules, client credentials and Slack

This trial does the checks of issue #388. `docs/decisions/0004-schedules-client-credentials-and-slack.md`
holds the results.

- `checks.mjs` does the automated checks 1 to 4. It needs no network and no secret.
- `slack.mjs` does the manual checks 5 and 10 with a real Slack workspace. A person
  runs it. It also gives live evidence for checks 6, 7 and 8.
- `slack-app-manifest.yaml` is the Slack app. #401 can copy it into the manual
  checklist.

The trial has its own `package.json` and its own lockfile, outside the pnpm workspace.
Run each command below in this directory, `trials/0004-schedules-and-slack`.

    pnpm install --ignore-workspace --frozen-lockfile

## The automated checks

    node checks.mjs

The script prints one `PASS`, `FAIL` or `INFO` line for each result. The last line is
`RESULT: all checks passed`, or the number of failed checks.

## The manual run with Slack

You need these things:

- Node.js 24 or later and pnpm.
- A Slack workspace where you can create an app. The user's free test workspace with
  two users is correct for this run.
- Docker, or a different local PostgreSQL, for the Zelkova instance of check 10.

The run needs no public URL. The app connects to Slack over a WebSocket, and it opens
no port on your computer.

### 1. Create the Slack app from the manifest

1. Open <https://api.slack.com/apps>, and click **Create New App**.
2. Click **From a manifest**, and select your workspace.
3. Select the **YAML** tab. Replace the text with the contents of
   `slack-app-manifest.yaml`.
4. Click **Next**, and then click **Create**.
5. On the **Install App** page, click **Install to Workspace**. Then click **Allow**.

### 2. Copy the two tokens

Copy each token into your shell only. Do not put a token in a file of the repository.
Do not paste a token in an issue, a pull request or a chat.

1. On the **Install App** page, copy the **Bot User OAuth Token**. It starts with
   `xoxb-`.
2. On the **Basic Information** page, find **App-Level Tokens**. Click
   **Generate Token and Scopes**.
3. Give the token the name `socket`. Add the scope `connections:write`. Click
   **Generate**.
4. Copy the token. It starts with `xapp-`.

### 3. Start a Zelkova instance on port 8080

Run these commands from the root of the repository. The first command starts a local
PostgreSQL in Docker:

    docker run -d --rm --name trial-0004-pg -e POSTGRES_PASSWORD=trial \
      -e POSTGRES_DB=zelkova_dev -p 127.0.0.1:55432:5432 postgres:17
    pnpm install
    pnpm build
    cd examples/api-client
    ZELKOVA_DATABASE_URL=postgres://postgres:trial@127.0.0.1:55432/zelkova_dev pnpm dev

Keep this terminal open. Check that `curl http://localhost:8080/healthz` prints
`{"status":"ok"}`. If a different Zelkova instance runs on a different URL, set
`ZELKOVA_URL` in the next step.

### 4. Start the trial app

Open a second terminal in `trials/0004-schedules-and-slack`. Then run:

    read -rs SLACK_BOT_TOKEN && export SLACK_BOT_TOKEN
    read -rs SLACK_APP_TOKEN && export SLACK_APP_TOKEN
    node slack.mjs 2>&1 | tee slack-run.log

Each `read` command waits for one token. Paste the `xoxb-` token after the first one
and the `xapp-` token after the second one. The shell does not show them. The script
never prints a token, and `.gitignore` keeps `slack-run.log` out of git.

The script prints `PASS 10a` and `PASS 10b` at once. If `10b` fails, check step 3.

Keep the terminal open until the script stops. If Slack gets no answer to a message, check that the script still runs. `2>&1` puts each error in the log too.

### 5. Do these steps in Slack

1. Open the app **Zelkova trial** in the Slack sidebar, under **Apps**. Send it a
   direct message, for example `hello`. The app replies in the thread of your
   message. Then it posts a message with the buttons **Yes** and **No** in the same
   thread.
2. Press **Yes**. The app posts a line in the thread that names you and the button.
3. Invite the app to a channel: write `/invite @zelkova` in the channel.
4. In that channel, write a message that mentions the app, for example
   `@zelkova report`. The app replies in the thread, and posts the buttons there.
5. Press **No** in that thread.
6. Send the direct message `noack` to the app. The app does not acknowledge this
   event. Slack then delivers it again. Wait up to six minutes for `PASS 5g`.
7. If each part has a `PASS` line, the script prints the summary and stops. Otherwise,
   press Ctrl+C to print the summary.

Bob, the second user, can do steps 2 or 5 in place of you. The line of the app then
names Bob.

### 6. Report the result

Copy the lines `PASS`, `FAIL` and `INFO` and the summary from `slack-run.log` into
issue #388. The lines hold Slack IDs, such as the team ID, and no token and no email.
Then stop the Zelkova instance with Ctrl+C, and run `docker stop trial-0004-pg`.
`zelkova dev` leaves its output in `examples/api-client/.zelkova/`, and `pnpm lint`
reads that directory. So delete it: `rm -rf examples/api-client/.zelkova`.

The script checks these parts:

| Part | Check |
| --- | --- |
| `5a` | The app receives a direct message. |
| `5b` | The app receives a mention in a channel. |
| `5c` | The app posts a reply in the thread of the message. |
| `5d` | The app posts a message with two Block Kit buttons. |
| `5e` | The app receives the press of a button. |
| `5f` | A button value of 200 characters comes back unchanged (check 7). |
| `5g` | Slack delivers an event again when the app does not acknowledge it, with the same `event_id` (check 8). |
| `5h` | `users.info` gives the email of the person and `is_email_confirmed` (check 6). |
| `10a` | The app connects in Socket Mode, with no request URL and no open port. |
| `10b` | The app reaches the Zelkova instance at `http://localhost:8080/healthz`. |

To delete the app after the run, open the app on <https://api.slack.com/apps>. Then
click **Delete App** on the **Basic Information** page.
