# Status and limits

This page states what Zelkova does now, the features that it does not have yet, and the
main limits of this version. It also states the reason for each limit.

## What Zelkova does now

- **Workflows and runs.** You write a workflow in TypeScript. A run saves each step, so
  it continues after a crash or a restart. A person can approve a step before the run
  continues. [Workflows and runs](../concepts/workflows-and-runs.md) states the model.
- **Entry points.** A run starts from the console, the HTTP API or a schedule. An AI
  assistant can start it through MCP, and a person can start it from Slack.
  [Workflows as APIs](../concepts/workflows-as-apis.md) lists each entry point.
- **Data and models.** Adapters connect a workflow to databases, HTTP APIs, file
  storage and AI models. Restricted data goes only to an approved model, and model
  budgets limit the cost.
  [Restricted contexts](../concepts/restricted-contexts.md) and
  [Model budgets](../concepts/model-budgets.md) state the rules.
- **People and secrets.** Roles control each action. Owners and administrators use a
  passkey or a second factor. A secret store keeps the secrets: the encrypted
  database store, 1Password, or `env` for development.
  [Identity and roles](../concepts/identity-and-roles.md) and [Secrets and connections](../concepts/secrets-and-connections.md) state the rules.
- **Websites without an API.** The browser adapter automates a website in a real
  browser, with a login session that a person renews.
  [Automate a website](../guides/browser-adapter.md) states the adapter.
- **Operation.** Two or more instances share one database, and an instance recovers
  the runs of a lost instance. Zelkova has health endpoints, a graceful shutdown,
  OpenTelemetry metrics, `zelkova check` and rolling upgrades.
  [Deploy an instance](../guides/deploy.md) states these parts.

The operator guides show two arrangements:

- [Arrangement A: run Zelkova in the cloud of the operator](../guides/arrangement-a.md);
- [Arrangement B: run Zelkova on an office server](../guides/arrangement-b.md);
- [Backup and restore](../guides/backup-and-restore.md);
- [Reach the office through Tailscale](../guides/tailscale.md).

## Checks with real services

The automated tests use fakes in place of real services, such as a fake KMS and a fake
API of each model vendor. These checks by hand used the real service:

| Part | Real service of the check | Limits of the check |
| --- | --- | --- |
| The master key provider `gcp-kms` | A Google Cloud KMS key | Only a key file gave the credentials. The metadata server of Google Cloud had no check |
| The model adapter for OpenAI-compatible APIs | OpenAI, Ollama and vLLM | Ollama ran the full report workflow. OpenAI and vLLM got only one tool call and one structured output |
| The 1Password secret store | A 1Password vault and a service account | No check used the token of a deleted service account |
| The browser adapter | Chromium and a Slack workspace | A fake supplier portal, not a real website |
| Two or more instances, recovery and the rolling upgrade | PostgreSQL in containers | All instances ran on one computer, with the `env` secret store |
| The Tailscale setup | A test tailnet with a stand-in office | A real NAS and the maintenance path of arrangement B have no check |

[The result of the check of the operation parts](https://github.com/zelkovajs/zelkova/issues/618#issuecomment-7614972490)
lists each limit of that run. The Tailscale guide states each part that its check did
not cover.

## Features that Zelkova does not have yet

| Feature | Plan |
| --- | --- |
| More key services for the master key, such as AWS KMS and Vault | When somebody asks for them |
| An S3 storage adapter | When somebody asks for it |
| A browser session for each person, and a pool of browser workers | Not planned yet |

## Production use

A production deployment needs a key service for the master key. The `env` provider
keeps the master key beside the database, so an instance refuses it when `NODE_ENV` is
`production`. Use the provider `gcp-kms` of Google Cloud KMS.
[The master key](../guides/master-key.md#the-rules-for-production) states the rule.

## The limits of this version

Zelkova makes some trade-offs on purpose, so that it stays small.

| Area | Limit | Reason |
| --- | --- | --- |
| Data access | An adapter reaches each system with one connection secret. The permissions of Zelkova are the only check for each person | Identity stays small, and a run needs no sign-in of a person at its time of execution |
| Secrets | The default `database` secret store keeps each value in the database, encrypted with the data keys. Each instance of a deployment uses one store | A small organization needs no secret service. A store outside Zelkova, such as 1Password, keeps the credentials out of a copy of the database |
| Tenancy | One deployment serves one organization | The data of each organization stays in a deployment of its own |
| Execution | One process serves the requests and executes the runs. A long run keeps its place for its full time | You build, deploy and monitor one image |
| System store | PostgreSQL only | The queue, the saved steps and the stored results need its features |
| MCP | A client without the MCP Tasks extension cannot get the result of a long run or answer its question. It gets a link to the console | The protocol forbids a task for such a client |
| Progress | A client polls for the status of a run. Zelkova does not stream the progress | A poll is easier to build and to operate |
| Upgrades | A new workflow version cancels the unfinished runs of the old version, also the runs that wait for an approval | A run never continues under code that it did not start with |
| Steps | A step runs at least once. A tool that must not run twice fails the run, and does not try again | No system can guarantee one execution with an outside system |
| Approvals | Each call of a model to an action tool needs an approval, unless the workflow exempts the tool | Zelkova cannot know which text had an effect on a model |
| Logs | Zelkova writes most log entries in the background. A crash can lose the entries of the last second | The logs never slow a run or make it fail |
| MCP retries | If an MCP client sends a tool call again after a network failure, a second run can start | An MCP tool call has no idempotency key. The HTTP API has one |
| Email | Zelkova sends no email. An administrator gives each invitation link to the person | No mail service to configure or to secure |
