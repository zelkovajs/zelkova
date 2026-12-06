# What is Zelkova

Zelkova is a framework for AI agent workflows in TypeScript. It has the shape of a web
framework: a small core, and adapters to each system outside the core. The core takes
in requests, runs named workflows and checks each access to data and to models.

A developer writes the workflows, the tools and the roles of an application. The
people of one organization then start the workflows from the console, from a program
or from an AI assistant. A workflow can read the data of the organization, ask a
model for a draft and wait for the approval of a person.

## Who uses Zelkova

| Person | What the person does |
| --- | --- |
| A developer | Writes the workflows, the tools, the data contexts and the roles file in TypeScript, and tests them |
| A person of the organization | Starts a workflow, follows the run and answers its questions |
| An administrator | Invites people, assigns roles, stores secrets and allows models |
| A program or an AI assistant | Starts a workflow for a person through the HTTP API or over MCP |

A typical workflow does a task of the organization from start to end. An example is a
monthly sales report. The workflow loads the sales from a database, and a model writes
a summary. Then an approver accepts the report, and the workflow saves it to a shared
drive.

## The name

The zelkova (느티나무) is a tree. It stands at the centre of a Korean village, and
the people of the village meet under it. In Zelkova, each request meets at the router
before it goes to its workflow.

## The pages of this section

| Page | What it explains |
| --- | --- |
| [Why Zelkova](./why.md) | The problem that Zelkova solves, and the philosophy behind it |
| [The structure](./architecture.md) | The core, the systems outside it, and the path of one request |
| [Core ideas](./core-ideas.md) | The seven principles of the design |
| [Compared with other tools](./comparison.md) | How Zelkova differs from other agent tools, and what it leaves out on purpose |
| [Status and limits](./status.md) | What this version can do, what comes next, and the limits of this version |

To build an application, go to [Getting started](../getting-started/index.md).
