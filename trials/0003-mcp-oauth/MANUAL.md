# Trial 0003: the manual run with Claude

This run does checks 3, 7 and 8 of issue #330. A person operates a real Claude
client against `server.mjs`. `docs/decisions/0003-mcp-tasks-and-oauth.md` holds the
other checks and the place for these results.

## What you need

- Node.js 24 or later and pnpm, on the computer that runs the server.
- A private HTTPS URL of the form `https://<host>.ts.net:<https-port>`.
  `tailscale serve` on the server computer sends it to `http://127.0.0.1:<port>`.
- Claude Code, on a computer in the same tailnet. It can be the server computer.

Use Claude Code for this run. Claude Code connects to the MCP server from your own
computer, so it can reach a tailnet URL. The claude.ai website, Claude Desktop and
the mobile apps connect from the Anthropic cloud. Anthropic documents its egress
range as `160.79.104.0/21`. That cloud cannot reach a tailnet URL. A test of those
products needs a public URL, for example `tailscale funnel`. This run does not use
one.

## 1. Start the server

Run these commands in the worktree, in `trials/0003-mcp-oauth`:

    pnpm install --ignore-workspace --frozen-lockfile
    PUBLIC_URL=https://<host>.ts.net:<https-port> PORT=8787 \
      TRIAL_PASSWORD='<a password of your choice>' \
      node server.mjs | tee run.log

The server listens only on `127.0.0.1`. It reads these environment variables:

| Variable | Effect | Default |
| --- | --- | --- |
| `PUBLIC_URL` | The URL that Claude uses. The server builds the issuer (`<PUBLIC_URL>/auth`), the resource (`<PUBLIC_URL>/mcp`) and the metadata URLs from it. | `http://localhost:<PORT>` |
| `PORT` | The local port on `127.0.0.1`. | `8787` |
| `TRIAL_EMAIL` | The email of the one account. | `alice@example.com` |
| `TRIAL_PASSWORD` | The password of that account. If you do not set it, the server makes one and prints it once. | a random value |
| `TRIAL_LEGACY` | `stateless` also serves MCP 2025-11-25 requests. Step 5 states when to use it. | `reject` |
| `TRIAL_QUICK_RUN_MS` | How long `tools/call` waits for a run before it returns a task. | `10000` |
| `TRIAL_TEST_CIMD` | `true` is for `client.mjs` only. Do not set it for this run. | unset |

Each log line is one JSON object. The log holds no password, token, code, cookie or
PKCE value. The server keeps all its data in memory, so a restart clears the account
session, the clients and the tokens.

Check that the URL works. This command must print the protected resource metadata:

    curl -s https://<host>.ts.net:<https-port>/.well-known/oauth-protected-resource/mcp

## 2. Connect Claude Code (check 3)

1. Record the version: `claude --version`.
2. Add the server:
   `claude mcp add --transport http zelkova-trial https://<host>.ts.net:<https-port>/mcp`
3. Start Claude Code with `claude`, and type `/mcp`.
4. Select `zelkova-trial`, and select the authentication item.
5. Claude Code opens a browser at the sign-in page. Sign in with the email and the
   password from step 1.
6. The consent page shows the client ID, the scope and the resource. Clear one
   checkbox, for example `data:customers:read`. Then select **Allow**.
7. The browser shows the success page of Claude Code. `/mcp` shows `zelkova-trial`
   as connected, with four tools.

Record these items:

- The Claude Code version, and whether `/mcp` shows the server as connected.
- The client ID on the consent page. Claude Code documents
  `https://claude.ai/oauth/claude-code-client-metadata`.
- These lines of `run.log`: `cimd.fetch`, `cimd.client-created`, `consent.after` and
  `grant.saved`. `grant.saved` must show the scope without the permission that you
  cleared.
- The `aud` value of the first `mcp.request` line. It must be
  `https://<host>.ts.net:<https-port>/mcp`.

If the connection fails, record the last `auth`, `mcp.401` and `mcp.response` lines.
Also record the error that Claude Code shows.

## 3. Read the capabilities (check 7)

This command lists what Claude Code sent in each MCP request:

    grep '"mcp.request"' run.log | jq -c \
      '{method, headerProtocolVersion, metaProtocolVersion, clientInfo, clientCapabilities, hasTasksExtension}'

Record the output for `server/discover`, `initialize` (if it occurs), `tools/list`
and `tools/call`. Record whether `hasTasksExtension` is `true` on `tools/call`.

## 4. Follow a task (check 8)

Ask Claude Code these four things in order. After each one, record what Claude
shows, and the `mcp.request` lines for `tools/call` and `tasks/*`.

1. "Call the quick_report tool of zelkova-trial for Korea."
   The run ends in one second. Claude must show the result, and the log must show
   no `tasks/get`.
2. "Call the slow_report tool of zelkova-trial."
   The call returns a task. The run ends after about 20 seconds. Record whether
   Claude polls `tasks/get` until `completed` and then shows "Slow report for KR.".
3. "Call the invoice_reminder tool of zelkova-trial for ACME."
   The task goes to `input_required`. Its status message holds a link to
   `/console/runs/<id>`, and `inputRequests` holds a URL elicitation with the same
   link. Record whether Claude shows the message and the link. Then open the link,
   and select **Approve**. Record whether Claude polls again and shows
   "The reminder was sent.".
4. "Call the ask_month tool of zelkova-trial."
   The task asks for a month with a form. Record whether Claude shows the form and
   sends `tasks/update`. A `tasks/update.keys` line shows the keys of the answer.

## 5. If Claude Code speaks only MCP 2025-11-25

The server serves only protocol 2026-07-28 by default. An older client sends
`initialize` with `protocolVersion` `2025-11-25`. The server then answers HTTP 400
with the error code `-32022`, and `/mcp` shows the server as failed.

If you see this, record the `initialize` line of step 3. That line answers check 7:
it holds the capabilities of the 2025 handshake. Then do these steps:

1. Stop the server with Ctrl-C.
2. Start it again with `TRIAL_LEGACY=stateless` added to the command of step 1.
3. Do steps 2 to 4 again, and record the results.

In this mode, a 2025 `tools/call` gets no task. The call waits up to 60 seconds. It
then returns the result, or the status message of the run as text.

## 6. Stop

1. Stop the server with Ctrl-C.
2. Remove the server from Claude Code: `claude mcp remove zelkova-trial`.
3. Give `run.log` to the person who writes the decision record. `run.log` stays out
   of git, because `.gitignore` in this directory lists `*.log`.
