# Concepts

This section explains the main parts of Zelkova, and how they work together. If you
are new to Zelkova, read the [Overview](../overview/index.md) first.

| Page | What it explains |
| --- | --- |
| [Workflows and runs](./workflows-and-runs.md) | A workflow, its steps, and the statuses of a run |
| [Identity and roles](./identity-and-roles.md) | Accounts, permissions, system roles and application roles |
| [Secrets and connections](./secrets-and-connections.md) | The adapters of an application, and their stored secrets |
| [Data security](./data-security.md) | Which data the instance encrypts, the chain of keys, and what a stolen copy of the database shows |
| [File contexts](./file-contexts.md) | How tools read and write files through storage adapters |
| [Restricted contexts](./restricted-contexts.md) | How a data context limits the models of a run after the run reads its data |
| [Model budgets and usage](./model-budgets.md) | How a budget limits the model spend of an account, a workflow or a run, and how to read the usage |
| [The console](./console.md) | The web client: its pages, and how it starts and follows a run |
| [Workflows as APIs](./workflows-as-apis.md) | How a program calls each workflow through the HTTP API, so one instance is the API server for many workflows |
| [Chat](./chat.md) | How a chat conversation becomes a run, with a proposal and a yes |

An application declares its workflows, tools, data contexts, adapters and models in
one application module. Zelkova runs each workflow. It also checks each access to data
and to models. A workflow reaches data only through tools, and a model only through
the LLM provider.
