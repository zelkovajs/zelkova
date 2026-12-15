# @zelkovajs/adapter-slack

The Slack adapter of Zelkova, a framework for AI agent workflows. The adapter is a
separate service. It connects one Slack workspace to Zelkova in Socket Mode, so it
needs no public URL and no open port. People then start workflows and answer the
questions of runs from Slack.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Install

Install the package in the project of the service:

    npm install @zelkovajs/adapter-slack

The package holds the Slack app manifest, `slack-app-manifest.yaml`. Create the Slack
app from it.

## Start the service

Give the service these environment variables:

| Variable | Value |
| --- | --- |
| `SLACK_BOT_TOKEN` | The bot token, `xoxb-...` |
| `SLACK_APP_TOKEN` | The app-level token, `xapp-...` |
| `ZELKOVA_URL` | The URL of the Zelkova deployment |
| `ZELKOVA_ADAPTER_CREDENTIAL` | The `zka_...` credential of the adapter registration |
| `SLACK_AUTO_LINK_BY_EMAIL` | Optional. Set `true` when the registration has `autoLinkByEmail` |

Then start the service:

    npx zelkova-slack

The service stops at `SIGTERM` and at `SIGINT`. If Zelkova refuses the credential,
the service stops with a non-zero exit code.

To start the adapter in your own code, use the class `SlackAdapter`. Without options,
it reads the same environment variables.

```ts
import { SlackAdapter } from '@zelkovajs/adapter-slack';

const adapter = new SlackAdapter();
process.on('SIGTERM', () => void adapter.stop());
await adapter.run();
```

The guide "Connect Slack" states how to create the app, register the adapter and link
a Slack user: <https://zelkovajs.com/guides/slack>.

## License

Apache-2.0
