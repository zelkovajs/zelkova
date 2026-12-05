# Status and limits

Zelkova grows in milestones. Each milestone is a scenario that a person can run from
start to end. This page states which milestones are complete and what comes next. It
also states the main limits of this version, and the reason for each limit.

## The milestones

| Milestone | Scenario | Status |
| --- | --- | --- |
| 1. First run | A developer writes the report workflow, and runs it from the console | Complete |
| 2. Approval | Alice starts the report, and Bob approves it before the run saves it | Complete |
| 3. From an AI assistant | Alice runs the report from Claude, and approves the action of the model in the console | Complete |
| 4. Every night, and from Slack | The report runs on a schedule, and Alice starts it from a Slack thread | Planned |
| 5. Safe with real data | Restricted data stays with an approved model, budgets hold, and the secrets stay secret | Planned. Some parts are available |
| 6. Running for a customer | An operator runs Zelkova for an organization, through crashes and upgrades | Planned. Some parts are available |
| 7. Websites without an API | The nightly report also reads a supplier portal that has no API, and Alice logs in again when its session expires | Planned |

The [Getting started](../getting-started/index.md) pages follow the scenarios of
milestones 1 to 3.

## Parts of later milestones that are available now

Some parts of milestones 4, 5 and 6 came early. You can use them now:

- two or more instances on one database, with the recovery of the runs of a lost
  instance;
- the health endpoints, a graceful shutdown and OpenTelemetry metrics;
- `zelkova check`, and `zelkova keys rewrap` for a new master key;
- the HTTP API adapter;
- the Logs page of the console;
- scheduled runs, with rules for missed runs and for runs that overlap.

[Deploy an instance](../guides/deploy.md), [The master key](../guides/master-key.md)
and [Run a workflow on a schedule](../guides/schedules.md) state these parts.

## Planned features

This version does not have these features. They come in later milestones.

| Feature | Milestone |
| --- | --- |
| Service accounts, so that a program or a schedule has an account of its own | 4 |
| Chat channels, such as Slack, through user adapters | 4 |
| The chat session manager, which turns a chat message into a request for a workflow | 4 |
| Links between a Zelkova account and an account on a chat platform | 4 |
| Restricted data contexts, which allow only approved models to see their data | 5 |
| Budgets for model use, for each account, each workflow or each run | 5 |
| Key services for the master key: AWS KMS, Google Cloud KMS and Vault | 5 |
| Passkeys and a second factor for administrators | 5 |
| More adapters: a model adapter for OpenAI-compatible APIs, and S3 | 5 |
| Deployments that an operator runs for an organization | 6 |
| The browser module, which uses a real browser to automate a website that has no API | 7 |

## Production use

This version supports a trial deployment only. A production deployment needs a key
service for the master key, and the key services are not available yet. The `env`
provider keeps the master key beside the database, so an instance refuses it when
`NODE_ENV` is `production`. [The master key](../guides/master-key.md#the-rules-for-production)
states the rule.

## The limits of this version

Zelkova makes some trade-offs on purpose, so that it stays small.

| Area | Limit | Reason |
| --- | --- | --- |
| Data access | An adapter reaches each system with one connection secret. The permissions of Zelkova are the only check for each person | Identity stays small, and a run needs no sign-in of a person at its time of execution |
| Secrets | Zelkova keeps the secrets encrypted in its own database | A small installation needs no extra infrastructure |
| Tenancy | One deployment serves one organization | The data of each organization stays in a deployment of its own |
| Execution | One process serves the requests and executes the runs. A long run keeps its place for its full time | You build, deploy and monitor one image |
| System store | PostgreSQL only | The queue, the saved steps and the stored results need its features |
| MCP | Only a client that supports the MCP Tasks extension can call a workflow | Zelkova supports only the latest version of the protocol |
| Progress | A client polls for the status of a run. Zelkova does not stream the progress | A poll is easier to build and to operate |
| Upgrades | A new workflow version cancels the unfinished runs of the old version, also the runs that wait for an approval | A run never continues under code that it did not start with |
| Steps | A step runs at least once. A tool that must not run twice fails the run, and does not try again | No system can guarantee one execution with an outside system |
| Approvals | Each call of a model to an action tool needs an approval, unless the workflow exempts the tool | Zelkova cannot know which text had an effect on a model |
| Logs | Zelkova writes most log entries in the background. A crash can lose the entries of the last second | The logs never slow a run or make it fail |
| MCP retries | If an MCP client sends a tool call again after a network failure, a second run can start | An MCP tool call has no idempotency key. The HTTP API has one |
| Email | Zelkova sends no email. An administrator gives each invitation link to the person | No mail service to configure or to secure |
