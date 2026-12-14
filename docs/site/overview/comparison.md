# Compared with other tools

Many tools run AI agents, and some of them also run durable workflows. This page
compares Zelkova with five groups of tools. It also states what Zelkova leaves out on
purpose. The comparison describes this version of Zelkova. The sources are at the end
of the page.

## Agent gateways

OpenClaw and Hermes Agent are open-source agent gateways. Each one puts one
gateway that runs all the time between many chat channels and an agent loop. Each one also has
a scheduler and a model layer that you can change.

| | Zelkova | OpenClaw | Hermes Agent |
| --- | --- | --- | --- |
| Built for | The automated workflows of an organization | The assistant of one person | The assistant of one person, which learns over time |
| Unit of work | A named workflow with an input schema | A turn of a conversation in a session | A turn of a conversation in a session |
| User side | The console, the HTTP API, the MCP server, and chat apps such as Slack through a chat service adapter | One gateway for all channels, such as WhatsApp, Telegram, Slack and Discord | One gateway with 28 platform adapters. It can also run as an MCP server |
| Trust model | Many people of one organization in each deployment. One account for each person, and a check on each operation | One trusted operator for each gateway. A separate gateway for each tenant | No documented model for many users |
| Data access | Data contexts over data and storage adapters, behind access management | Tools on the host: shell, files, browser and plugins | Tools on the host, and MCP servers |
| Memory and skills | None. The workflows and the data hold the knowledge of the organization | Memory files and skills | Memory files and skills |
| Sandbox | At the level of the data, through access management | An optional container or a remote sandbox | Backends that you can change, such as Docker, SSH and Modal |

A gateway reads the intent of a person and acts for that person. So it manages chat
sessions, memory and an open-ended agent loop. Zelkova runs the workflows of an
organization against the data of that organization. So it puts its effort into the
router, identity and the checks on data.

Zelkova also has a scheduler and chat channels, such as Slack. A schedule starts a
workflow at set times. [Run a workflow on a schedule](../guides/schedules.md) states
how. In a chat, the chat session manager proposes a workflow, and the person confirms
it. [Chat](../concepts/chat.md) and [Connect Slack](../guides/slack.md) state how.

## Other groups of tools

Other frameworks and platforms also run agent workflows that continue after a restart
and stop for a person. They fall into four groups.

| Group | Examples | What they share with Zelkova | Where Zelkova differs |
| --- | --- | --- | --- |
| Code-first agent frameworks | Mastra, LangGraph with LangSmith Deployment, Microsoft Agent Framework, Inngest AgentKit | Workflows in code that save their state, stop for the approval of a person, and continue. Mastra is in TypeScript, and it can publish its tools and agents as an MCP server | They center on the agent and its workflow. The application decides who the caller is and what data the caller can see. Some sell roles in an enterprise tier. Zelkova puts accounts and a check on each data operation in the core |
| Durable execution engines | Temporal, Restate, DBOS Transact, Vercel Workflow DevKit | Steps that save their results, so a run continues after a crash | They are parts for other systems, not application frameworks. They have no router, identity, access management, model checks or MCP server. Zelkova uses DBOS Transact as its engine |
| Self-hosted workflow platforms | n8n, Dify | Self-hosted workflows that call models, and that MCP clients can call as tools | A person draws the workflows in a visual editor. Single sign-on, roles and audit logs are paid enterprise features. Access control decides who can edit or run a workflow. It does not check each data read against the person who started the run |
| Managed agent platforms | Amazon Bedrock AgentCore | A gateway in front of the tools, the identity of the user in the agent, and Cedar policies for the tool calls | It is a set of managed AWS services, not a framework that an organization runs itself. Its policies apply to the tool calls at the gateway, not to the operations behind them |

Zelkova puts these parts in one self-hosted process:

- one account for each person, in the console, the HTTP API and an MCP client;
- a permission check on each data operation, with the connection secrets in one place;
- approvals of the actions of a model, which only a person can give;
- a permission for each model, which access management checks for each account;
- runs that an MCP client follows through the MCP Tasks extension.

Other stacks get these parts when a team joins an agent framework, a durable engine,
an identity provider and a gateway. Zelkova designs the parts together.

## What other tools do better today

- Mastra and LangGraph have mature tools for developers, with traces and evaluations.
- Temporal and Restate have years of use in production at a large scale.
- n8n and Dify let people who cannot write code build workflows.
- AgentCore needs no infrastructure of the organization.

This version of Zelkova has none of these.

## What Zelkova leaves out on purpose

| Feature | Why Zelkova leaves it out |
| --- | --- |
| Long-term memory | The knowledge of an organization lives in its workflows and its data sources. A memory file is one more thing to manage and to keep correct |
| Skills | A skill holds instructions for a task, and so does a workflow. Zelkova has only workflows |
| Sandboxes for the machine | A container sandbox isolates the CPU, the memory and the files of a machine. The data of an organization is outside the machine, so Zelkova isolates the data instead. Access management limits what each run can read and write |
| Sub-agents and context compression | These serve long, open-ended conversations. A chat app or an AI assistant handles the general chat, and it calls the workflows of Zelkova through the MCP server |

## Sources

- [OpenClaw: security trust model](https://docs.openclaw.ai/gateway/security/trust-model)
- [OpenClaw: scheduled tasks (cron)](https://docs.openclaw.ai/cron-jobs)
- [OpenClaw architecture: how the gateway and agents work](https://www.atlantic.net/cloud-platform/how-openclaw-works/) (Atlantic.Net)
- [How does OpenClaw work?](https://www.godaddy.com/resources/skills/how-does-openclaw-work) (GoDaddy)
- [Hermes Agent documentation](https://hermes-agent.nousresearch.com/docs) (Nous Research)
- [Hermes Agent C4 architecture, v0.16](https://yoniebans.github.io/hermes-architecture/) (community-written)
- [Mastra framework](https://mastra.ai/framework) and [suspend and resume](https://mastra.ai/docs/workflows/suspend-and-resume)
- [Mastra review](https://geekflare.com/open-source/mastra/) (Geekflare)
- [LangGraph Platform is now generally available](https://blog.langchain.com/langgraph-platform-ga) and [custom authentication and access control in LangGraph](https://blog.langchain.com/custom-authentication-and-access-control-in-langgraph) (LangChain)
- [Microsoft Agent Framework overview](https://learn.microsoft.com/agent-framework/overview/agent-framework-overview)
- [Inngest durable agents](https://www.inngest.com/docs/learn/durable-agents)
- [Temporal AI framework integrations](https://temporal.io/blog/ai-framework-integrations)
- [Restate for AI agents](https://docs.restate.dev/ai)
- [DBOS Transact](https://dbos.dev/dbos-transact)
- [Vercel Workflow Development Kit](https://vercel.com/blog/introducing-workflow)
- [n8n enterprise features](https://www.lowcode.agency/blog/n8n-enterprise) (LowCode Agency) and [n8n MCP server guide](https://mcpplaygroundonline.com/blog/n8n-mcp-server-guide) (MCP Playground)
- [Dify](https://dify.ai/)
- [Amazon Bedrock AgentCore: Gateway and Policy permissions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-permissions.html) and [policy sessions and identity propagation](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-session-based-temporal.html)
