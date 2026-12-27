# Connect an MCP client

An instance serves an MCP server at `<publicUrl>/mcp`. An MCP client, such as Claude
Code, then shows each workflow that you may start as a tool. The client starts a run
when it calls the tool.

## Add the server to the client

Give the client the address `<publicUrl>/mcp`. For Claude Code, run this command. Use
the `server.publicUrl` of your instance in place of `https://zelkova.example.com`:

    claude mcp add --transport http zelkova https://zelkova.example.com/mcp

The first request of the client gets the HTTP status `401`. The response tells the
client where the OAuth server of the instance is. The client then opens your browser,
and you sign in and approve the client. [The console](../concepts/console.md#connect-an-mcp-client)
states these steps.

The client must reach the address of the instance. A client that runs in a cloud
service, such as the claude.ai website, cannot reach an address in a private network.

## What the client needs

The MCP server speaks only the MCP protocol version `2026-07-28`. It refuses an older
version with the HTTP status `400` and the JSON-RPC error `-32022`.

The MCP Tasks extension, `io.modelcontextprotocol/tasks`, is optional. A client that
declares it can follow a long run and answer its questions. A client without it can
still call each tool. [A client without the Tasks extension](#a-client-without-the-tasks-extension)
states what such a client gets.

## The tools

The server lists one tool for each workflow that you may start. The tool has the name,
the description and the input schema of the workflow. The list follows your roles and
the permissions of the client grant. So two people can see different tools.

An MCP tool takes a JSON object. If the input of a workflow is not an object, the tool
has one property, `input`. The client puts the workflow input there.

The client may keep the list for the time in `mcp.toolsListTtl`. The default is 60
seconds. A change to your roles can then take up to that time to show in the client.

## A tool call

A tool call starts a run. The trigger of the run is `mcp`. The server then waits for
the run for the time in `mcp.quickRunWait`. The default is 10 seconds.

| The run in that time | The result of the call |
| --- | --- |
| Succeeds | The result of the run. A JSON object also comes as structured content |
| Fails | A tool error with the error body and the run ID. If a step failed, the body also names the step |
| Waits for an answer, or does not end | A task with the run ID as the task ID |

The status message of a task names the run, its state and the link to the run in the
console: `<publicUrl>/runs/<id>`. The model of a client often does not see the forms
that the client shows to you. So the message also holds the question of a wait, and
it states who can answer it. Open the link to follow the run or to answer its question.

An error before the run starts is a tool error with the error body. Examples are an
input that does not match the schema, or a workflow that you may not start. The server
then starts no run.

The MCP server has no idempotency key. If a client sends a call again after a network
failure, the instance can start a second run.

### A client without the Tasks extension

Such a client gets the same result or tool error if the run ends in the time of
`mcp.quickRunWait`. It never gets a task. If the run does not end in that time, or if
it waits for an answer, the client gets a text message.

The message names the run and holds the link to the run in the console. It also holds
the question of a wait. It tells the model not to call the tool again, because each
call starts a new run.

The run continues after the message. The client cannot get the result later, so open
the link to see the result or to answer the question.

## Follow a task

The client follows a task with three methods of the Tasks extension. The task ID is
the run ID.

| Method | What it does |
| --- | --- |
| `tasks/get` | Gives the state of the task. A finished task holds the result or the error |
| `tasks/update` | Gives the answer to the question of a waiting run |
| `tasks/cancel` | Cancels the run. The client then sees the `cancelled` state with `tasks/get` |

Only the person who started the run, or a person who may answer its question, can see
the task. For each other caller, the server gives the same error as for a task that
does not exist.

### The state of a task

| Task state | What `tasks/get` gives |
| --- | --- |
| `working` | The status message |
| `input_required` | The question, as a form or as a link to the console |
| `completed` | The result. Its first text states the run and its outcome. The second text holds the result as JSON |
| `failed` | The JSON-RPC error `-32000`. The message names the run, the step and the error. `data` holds the error body |
| `cancelled` | The status message, with the reason of the cancel |

### A question from a run

If the client may answer the question, `tasks/get` gives a form. The client shows the
form to you, and it sends your answer with `tasks/update`. The run then continues. If
you decline the form, the run still waits. You can then answer in the console.

Some questions take their answer only in the console. An approval of an action that a
model asks for is an example: only a person can give it. For such a question,
`tasks/get` gives no form. It gives the link to the run in the console. Open the link,
and answer there.

Claude Code sends `tasks/update` after you open the link. That update only states
that you saw the link. The server ignores it, and the run waits for your answer in
the console. The server refuses an update that holds an answer to such a question.

## Settings

| Setting | What it does |
| --- | --- |
| `mcp.quickRunWait` | How long a tool call waits for its run. With `0s`, the call does not wait: it returns a task, or a message to a client without the Tasks extension |
| `mcp.toolsListTtl` | How long a client may keep the list of tools |

[The configuration reference](../reference/configuration.md) lists each setting.
