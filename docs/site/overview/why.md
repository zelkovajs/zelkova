# Why Zelkova

## Start from a web framework

A web framework solves three problems for a web application. It takes in each
request. It sends each request to its handler. It also keeps the logic apart from the
data. Teams know these patterns, and the patterns work in production. So Zelkova
starts from the layers of a web framework.

## Two assumptions that agent work breaks

A web framework assumes two things that are not true for the work of an AI agent.

- **A request is short.** A web request ends in milliseconds. An agent run can take
  minutes, call many tools and stop to wait for a person. If a server restarts in the
  middle of a run, the run must not start again from zero.
- **A person sends each request.** A program and an AI assistant also call the
  workflows. An AI assistant calls a workflow as a tool over MCP. It acts for a
  person, but it is not that person.

Zelkova keeps the layers of a web framework, and it adds what these two differences
need. A run is durable and asynchronous. The router returns a run ID at once, and the
caller reads the result later. Each finished step keeps its result, so a run
continues after a restart. Each caller acts for an account, and a client such as an
AI assistant gets only the permissions that the person gives it.

## The server is the only authority over data

One rule of the web stays the same. The server is the only part with authority over
data, and it controls each access to data. In Zelkova, a workflow and a model reach
data only through declared tools. Access management checks each operation against the
permissions of the caller.

A model reads text from many sources, and some of that text can hold instructions. So
Zelkova does not trust a model with an action. When a model calls a tool that changes
something, the run stops. A person must approve the call first.

## What Zelkova is not

Zelkova is not a personal assistant, and it is not a general chat agent. It does not
keep a memory of conversations, and it does not run an open-ended agent loop. It runs
the named workflows of an organization against the data of that organization.
[Compared with other tools](./comparison.md) explains the difference.

## Related pages

- [The structure](./architecture.md) shows the parts of Zelkova.
- [Core ideas](./core-ideas.md) states each principle in one short section.
