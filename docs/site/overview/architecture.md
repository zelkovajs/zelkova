# The structure

Zelkova has a core and five entities outside it. This page shows the parts, the
pattern that connects them, and the path of one request.

## The core and the five outside entities

The five outside entities are users, data sources, storage, model providers and the
key store. The core reaches each one through its own layer of adapters. So the core
does not know which database, file system or model is on the other side.

![The core, with an adapter layer to each outside entity](./overview.svg)

| Entity | What it is | How the core reaches it in this version |
| --- | --- | --- |
| Users | The console, web apps, programs, MCP clients and chat apps such as Slack | The web server and the MCP server. A chat app reaches the web server through a chat service adapter, such as the Slack adapter |
| Data sources | Databases, HTTP APIs and websites of the organization | Data adapters, such as `PostgresAdapter` and `HttpApiAdapter`. A browser adapter reaches a website that has no API |
| Storage | File systems and cloud drives | Storage adapters, such as `FileSystemAdapter` and `GoogleDriveAdapter` |
| Model providers | The vendors of AI models | Model adapters, such as `AnthropicModel` |
| Key store | The place that holds the master key | The master key provider: `env`, or `gcp-kms` for Google Cloud KMS |

Users start requests, and the requests come in to the core. The other four entities
only answer the requests of the core.

## Ports and adapters

Zelkova uses the ports-and-adapters pattern. Its other name is the hexagonal pattern.
The core defines the interface that it needs. An adapter translates one outside system
to that interface. So an organization can add a database, a file system or a model
vendor, and the core does not change.

You can write an adapter of your own. Each adapter must pass the conformance suite of
its kind. [Write an adapter](../guides/write-an-adapter.md) states how.

## The four groups of the core

The core has four groups of modules. Work goes down through the groups. Intake makes
requests, and the runtime decides what to do. Governance checks each call out of the
core, and the outbound group reaches the systems outside.

![The core in four groups: intake, runtime, governance and outbound](./core.svg)

The diagram draws only the paths that the order of the groups does not show.

| Group | Modules in this version | What the group does |
| --- | --- | --- |
| Intake | The web server, the MCP server, the chat session manager, the scheduler and the login view | Turns each call into one internal request for the router |
| Runtime | The router, the workflows and the tools | Decides what to do. It holds no credential |
| Governance | Identity, access management, the logger and the system store | Knows the caller, checks each call out of the core, records what happens, and keeps the state and the secrets |
| Outbound | The data contexts, the data and storage adapters, the LLM provider and the browser module | Reaches the data of the organization and the model providers, each with its credential |

The router checks who may start each workflow. After that, each call out of the core
goes through access management. A data context asks access management before each
operation, and the LLM provider asks before each model turn. Two paths are exceptions.
The system store reaches the key store itself, only to wrap and unwrap the data keys.
If the configuration names an OTLP endpoint, each instance sends its metrics there.

The system store is a PostgreSQL database. It holds the runs, the steps, the
accounts, the secrets and the logs. It never sits behind an adapter of the
organization. So a slow database of the organization cannot stop the record of a
run.

## The path of one request

These steps show what happens when a person starts a workflow.

1. The caller sends a request to the web server or to the MCP server. The entry
   point authenticates the caller, and it makes one internal request.
2. The router checks the request. The workflow must exist, and the caller must hold
   its permissions. The input must match the schema.
3. The router writes the run with the status `queued`. It returns the run ID to the
   caller at once.
4. An instance takes the run from the queue. The workflow executes its steps, and
   each step saves its result in the system store.
5. A step calls a tool. The tool calls an operation of a data context. Access
   management checks the operation, and an adapter reaches the outside system.
6. A model call goes through the LLM provider. The provider checks that an
   administrator allowed the model, and that the caller holds its permission. Then a
   model adapter sends the call.
7. The logger records the state of the run, each tool call and each model call. The
   caller reads the status and the result with the run ID.

The router is the one point that each request goes through. So each entry point gets
the same checks, the same run ID and the same logs. The router is deterministic. Each
request names its workflow, and the same request always goes to the same workflow.

## One process, many instances

An instance is one process of the application. Each instance serves requests and
executes runs in the same process. Zelkova has no separate worker service.

The queue and the saved steps use DBOS Transact, an open-source library. It keeps
them in the system store. Two or more instances can use the same database. If one
instance stops, a different instance continues its runs from the last finished step.
[Deploy an instance](../guides/deploy.md) states the recovery.

## One deployment for one organization

Zelkova has many users, but one deployment serves one organization only. The
accounts, the secrets, the system store, the master key and the logs belong to that
organization. To serve a second organization, deploy a second application with its
own database and its own master key.

## Related pages

- [Core ideas](./core-ideas.md) states the principles behind this structure.
- [Workflows and runs](../concepts/workflows-and-runs.md) explains the steps and the
  statuses of a run.
- [Identity and roles](../concepts/identity-and-roles.md) explains identity and access
  management.
