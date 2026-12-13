# Core ideas

Seven principles shape Zelkova. Each section below states one principle and the
reason for it. Each section also links to the page with the details.

## A workflow is the unit of work

A workflow is a named job with an input schema. A caller always names the workflow
that it wants. The same request always goes to the same workflow, and no model
chooses the workflow for the caller.

A name and a schema are enough to define an endpoint. So each workflow is an endpoint
of the HTTP API and a tool for an MCP client, and it needs no more code.

[Workflows and runs](../concepts/workflows-and-runs.md) and
[Workflows as APIs](../concepts/workflows-as-apis.md) state the details.

## Runs are durable and asynchronous

A run can take minutes or days, so the caller does not wait for it. The router
returns a run ID at once. The caller then reads the status and the result with that
ID.

A run does its work in named steps, and each step saves its result. If an instance
stops, the run continues after the restart. A finished step does not run again. A run
can also stop at a question and wait for the answer of a person.

[Workflows and runs](../concepts/workflows-and-runs.md) states the steps, the waits
and the statuses of a run.

## Data only through declared tools, with a check on each operation

A workflow reaches data only through tools, and a model reaches data only through the
tools that a workflow offers to it. A tool calls an operation of a data context, and
an adapter reaches the system. The application declares each tool and each operation
in code. So the list of tools is the full list of what a run can do to data.

Access management checks each operation against the permissions of the caller. A
data adapter runs only its named operations. So a workflow or a model cannot send SQL
or an HTTP request of its own.

The runtime that runs a workflow holds no credential. Only the outbound modules reach
the data of the organization and the models: the data contexts and the LLM provider.
Each one asks access management before each call.

[Identity and roles](../concepts/identity-and-roles.md) explains the permissions.
[File contexts](../concepts/file-contexts.md) shows a context over files.

## One account for each person, on each channel

Each person has one Zelkova account. The person uses the same account in the console,
through the HTTP API and through an MCP client. Each run records the account and the
entry point of its request.

An MCP client acts for a person through an OAuth token. The token never gives more
than the permissions of the person, and the person can give it fewer. The person can
revoke the access of the client at any time.

[Identity and roles](../concepts/identity-and-roles.md) explains the accounts, the
roles and the client grants.

## Only a person approves an action of a model

Text in the data of an organization can hold instructions for a model. So a model can
call a tool that a person does not want. Zelkova divides the tools in two groups by
their effect:

- A read tool only returns data. A model can call it at any time.
- An action tool changes something, or sends data outside Zelkova. Each call of a
  model to an action tool stops the run until a person approves it.

An OAuth client, such as an AI assistant, cannot give the approval. Such a client can
be a model, and a model must not approve its own call. A workflow that calls a tool in
its own code needs no approval, because a person reviewed that code.

[Offer tools to a model](../guides/model-tools.md) states the approval, and
[Write an action tool](../guides/action-tools.md) states the effects.

## Models only through the LLM provider

Each model call goes through one module, the LLM provider. The provider has one model
adapter for each vendor, and a workflow asks for a model by name. So you can change a
vendor in one place.

Before each model turn, the provider makes two checks. An administrator must allow the
model, and the caller must hold the permission `model:<name>`. The provider also
records the tokens and the cost of each turn.

[Identity and roles](../concepts/identity-and-roles.md#models) states the checks.

## Secrets encrypted under one master key

Zelkova keeps each secret in its own database, encrypted. Examples are a database
password and a model API key. Zelkova also encrypts the input, the result and the
saved steps of each run, and the data of each log entry.

A data key encrypts each value, and one master key encrypts each data key. A copy of
the database without the master key shows no secret. The API never returns the value
of a secret.

[Data security](../concepts/data-security.md) states which data stays plain, and what
a stolen copy of the database shows. [Secrets and connections](../concepts/secrets-and-connections.md)
and [The master key](../guides/master-key.md) state the details.
