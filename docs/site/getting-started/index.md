# Getting started

This section takes you from an empty directory to a finished run of a workflow. Do
the pages in this order:

1. [Create a project](./create-a-project.md): write a new project, and run its test.
2. [The first run](./first-run.md): start an instance, set up the first owner, and
   run the workflow from the console.
3. [Add an approval](./approval.md): add a second person, who approves each run before
   the run saves a file.
4. [From an AI assistant](./from-an-ai-assistant.md): start the run from Claude Code,
   and give the model two tools. A person approves the action of the model.
5. [Every night, and from Slack](./every-night-and-from-slack.md): run the report each
   night on a schedule, and start it from a Slack thread.
6. [Safe with real data](./safe-with-real-data.md): keep the CRM data on a self-hosted
   model, set model budgets, and keep the master key in Google Cloud KMS.
7. [Automate a website](../guides/browser-adapter.md): read a supplier portal that has
   no API with a browser adapter. When the session expires, the owner of the
   connection logs in again.

## What you need

| Item | Needed for |
| --- | --- |
| Node.js 24 or later | each step |
| npm, pnpm, Yarn or Bun | the new project and its dependencies |
| A PostgreSQL 16 server or later, with `createdb` and `psql` | the instance and the data of the workflow |
| An Anthropic API key | the model of the workflow |
| `curl` | the storage of the two secrets |
| Claude Code | the page From an AI assistant |
| A Slack workspace that you own | the page Every night, and from Slack |
| Ollama, or a different runtime with an OpenAI-compatible API | the page Safe with real data |
| A Google Cloud project with Cloud KMS | the page Safe with real data |
| Docker | the browser worker of the page Automate a website |

The test of the new project needs no database and no API key. The test uses an
embedded PostgreSQL in memory.

`zelkova dev` does not start a database, and it does not use an embedded database.
It connects to the PostgreSQL server that `ZELKOVA_DATABASE_URL` names. If the
server does not answer within 30 seconds, the command stops.
