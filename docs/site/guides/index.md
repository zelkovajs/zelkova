# Guides

This section gives the steps for each operation task, such as a deployment, a
migration or a key rotation.

| Guide | What it covers |
| --- | --- |
| [Configuration](./configuration.md) | The configuration file, the environment overrides, `zelkova check` and `zelkova config` |
| [Deploy an instance](./deploy.md) | The build, `zelkova migrate`, `zelkova start`, the health endpoints, the shutdown, the metrics and the rolling upgrade |
| [Arrangement A: run Zelkova in the cloud of the operator](./arrangement-a.md) | Two or more instances, PostgreSQL, Cloud KMS, the office through Tailscale, and the upgrade |
| [Arrangement B: run Zelkova on an office server](./arrangement-b.md) | One instance with `compose.yaml`, the reverse proxy, the backup job, the maintenance path and the upgrade |
| [Backup and restore](./backup-and-restore.md) | The backup of the database and the master key, the restore steps, what resumes after a restore, and a lost master key |
| [Reach the office through Tailscale](./tailscale.md) | The tailnet policy, the office device, the sidecar of an instance, userspace mode, the office NAS and the maintenance path |
| [The master key](./master-key.md) | The `env` provider, the rules for production and `zelkova keys rewrap` |
| [Read secrets from 1Password](./1password.md) | The `1password` secret store: the service account, the references, the checks, the rate limits and the errors |
| [Build a custom console](./custom-console.md) | The sign-in flow, the Origin check, a Vite dev proxy, the errors, run polling, the CSP and the deployment |
| [Write an action tool](./action-tools.md) | Class tools with `@Tool` and `@Context`, the effect check and `repeatSafe` |
| [Offer tools to a model](./model-tools.md) | The tool loop of `llm.generate`, `maxTurns`, the approval of action tools and `autoApprove` |
| [Send images to a model](./model-images.md) | The `images` field of `llm.generate`, a URL or base64 data, the limits and the support of a model |
| [Read an HTTP API](./http-api.md) | The HTTP API adapter: its configuration, the credential, the rules and the errors |
| [Read a PostgreSQL database](./postgres.md) | The PostgreSQL adapter: its configuration, the operations, the credential, the pool, the timeouts, the errors and the limits |
| [Migrate an application database](./app-migrations.md) | The migrations of the tables of the application: the targets, the migration credential, the start check and the baseline |
| [Automate a website](./browser-adapter.md) | The browser adapter: when to use it, the browser connection, the session check, the operations, the downloads, the session file login, the login view, the re-login wait, the safety rules and the tests |
| [Use an Anthropic model](./anthropic.md) | The Anthropic adapter: its configuration, the effort, the key, the open, the refusal fallback, its cost and the errors |
| [Use an OpenAI-compatible model](./openai-compatible.md) | The adapter for OpenAI, Ollama and vLLM: its configuration, the key, the capabilities, the context of Ollama and the errors |
| [Write an adapter](./write-an-adapter.md) | A data adapter, a storage adapter and a model adapter of your own, the conformance suites and the package |
| [Write a chat service adapter](./chat-service-adapter.md) | A chat platform service with `@zelkovajs/adapter-kit`: the adapter class, buttons, the retries and `fakeZelkova` |
| [Connect Slack](./slack.md) | The Slack adapter: the Slack app, the registration in Zelkova, the service and the link of a Slack user |
| [Connect an MCP client](./mcp-client.md) | The address `/mcp`, the Tasks extension, the tools, quick runs and tasks, and the `mcp` settings |
| [Run a workflow on a schedule](./schedules.md) | `/v1/admin/schedules`, the account of a scheduled run, the time zones, and the policies for missed and overlapping runs |
| [Run workflows from CI](./service-accounts.md) | A service account, its client credentials, the token request and a run with `curl` |
| [Testing](./testing.md) | `createTestingModule`, and `startTestInstance` for a browser test of a custom console |
