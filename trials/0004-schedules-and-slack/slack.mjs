// Trial 0004: the manual checks 5 and 10 of issue #388, with a real Slack workspace.
//
// The script connects to Slack in Socket Mode with @slack/socket-mode and posts with
// @slack/web-api. It opens no port, and Slack needs no public URL. README.md states
// the steps for the person.
//
// Run: SLACK_BOT_TOKEN=... SLACK_APP_TOKEN=... node slack.mjs
// Environment (optional): ZELKOVA_URL, default http://localhost:8080.
//
// The script prints a PASS line for each part when it sees the part, and a summary of
// all parts when each part passes or when you press Ctrl+C. It never prints a token.
import { SocketModeClient, LogLevel } from '@slack/socket-mode';
import { WebClient } from '@slack/web-api';

const botToken = process.env.SLACK_BOT_TOKEN ?? '';
const appToken = process.env.SLACK_APP_TOKEN ?? '';
const zelkovaUrl = (process.env.ZELKOVA_URL ?? 'http://localhost:8080').replace(/\/$/, '');
if (!botToken.startsWith('xoxb-') || !appToken.startsWith('xapp-')) {
  console.error('FAIL setup: set SLACK_BOT_TOKEN (starts with xoxb-) and SLACK_APP_TOKEN (starts with xapp-).');
  process.exit(2);
}

const parts = {
  '5a': 'the app receives a direct message',
  '5b': 'the app receives a mention in a channel',
  '5c': 'the app posts a reply in the thread of the message',
  '5d': 'the app posts a message with two Block Kit buttons',
  '5e': 'the app receives the press of a button',
  '5f': 'a button value of 200 characters comes back unchanged (check 7)',
  '5g': 'Slack delivers an event that the app does not acknowledge again, with the same event_id (check 8)',
  '5h': 'users.info gives the email of the person, with is_email_confirmed (check 6)',
  '10a': 'the app connects in Socket Mode and listens on no port',
  '10b': `the app reaches Zelkova at ${zelkovaUrl}/healthz`,
};
const passed = new Map();
function pass(id, detail) {
  if (passed.has(id)) return;
  passed.set(id, detail);
  console.log(`PASS ${id}: ${parts[id]}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
  if (passed.size === Object.keys(parts).length) finish();
}
function fail(id, detail) {
  console.log(`FAIL ${id}: ${parts[id]} ${JSON.stringify(detail)}`);
}
function finish() {
  console.log('--- summary');
  for (const id of Object.keys(parts)) console.log(`${passed.has(id) ? 'PASS' : 'FAIL'} ${id}: ${parts[id]}`);
  const missing = Object.keys(parts).filter((id) => !passed.has(id));
  console.log(missing.length === 0 ? 'RESULT: all parts passed' : `RESULT: ${missing.length} part(s) not seen: ${missing.join(', ')}`);
  void socket.disconnect().catch(() => {}).finally(() => process.exit(missing.length === 0 ? 0 : 1));
}
process.on('SIGINT', finish);

const web = new WebClient(botToken, { logLevel: LogLevel.ERROR });
const socket = new SocketModeClient({ appToken, logLevel: LogLevel.ERROR });

// The button value has 200 characters, the largest action token of SPECS (Adapter kit, Action tokens).
const token = (choice) => `${choice}.`.padEnd(200, 'x');

async function reachZelkova() {
  try {
    const response = await fetch(`${zelkovaUrl}/healthz`);
    const body = await response.json().catch(() => null);
    if (response.status === 200 && body?.status === 'ok') pass('10b', { status: response.status, body });
    else fail('10b', { status: response.status, body });
  } catch (error) {
    fail('10b', { error: error.cause?.code ?? error.message });
  }
}

/** The reply in the thread, and then the message with the two buttons in the same thread. */
async function answer(event, kind) {
  const thread = event.thread_ts ?? event.ts;
  await web.chat.postMessage({ channel: event.channel, thread_ts: thread, text: `Trial 0004: I received your ${kind}.` });
  pass('5c', { kind, thread: `${event.channel}:${thread}` });
  await web.chat.postMessage({
    channel: event.channel,
    thread_ts: thread,
    text: 'Trial 0004: press a button.',
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: 'Trial 0004: press a button.' } },
      {
        type: 'actions',
        elements: [
          { type: 'button', action_id: 'trial-yes', text: { type: 'plain_text', text: 'Yes' }, style: 'primary', value: token('yes') },
          { type: 'button', action_id: 'trial-no', text: { type: 'plain_text', text: 'No' }, value: token('no') },
        ],
      },
    ],
  });
  pass('5d', { valueLength: token('yes').length });
}

async function readEmail(userId) {
  const { user } = await web.users.info({ user: userId });
  // The script prints only whether the email exists, not the email.
  const detail = { hasEmail: typeof user?.profile?.email === 'string' && user.profile.email.length > 0, is_email_confirmed: user?.is_email_confirmed ?? null };
  // The SPECS rule reads is_email_confirmed, so the part needs the field as well as the email.
  if (detail.hasEmail && typeof detail.is_email_confirmed === 'boolean') pass('5h', detail);
  else fail('5h', detail);
}

// The adapter drops a second delivery of an event by its event_id. A retry has a new
// envelope_id, so the envelope_id cannot find a duplicate.
const seen = new Map(); // event_id -> time of the first delivery
let noAck; // the event_id of the "noack" message, while the script waits for its retry

socket.on('slack_event', async ({ ack, type, body, retry_num: retryNum, retry_reason: retryReason }) => {
  try {
    if (type === 'events_api') {
      const event = body.event;
      const eventId = body.event_id;
      if (seen.has(eventId)) {
        await ack();
        const detail = { eventId, retry_num: retryNum, retry_reason: retryReason, secondsAfterFirst: Math.round((Date.now() - seen.get(eventId)) / 1000) };
        console.log(`INFO dropped a second delivery of an event ${JSON.stringify(detail)}`);
        if (eventId === noAck) {
          noAck = undefined;
          pass('5g', detail);
        }
        return;
      }
      seen.set(eventId, Date.now());
      // A message of a bot, the trial app too, has bot_id. An edit or a join has a subtype.
      if (event.type === 'message' && event.channel_type === 'im' && event.bot_id === undefined && event.subtype === undefined) {
        if (event.text?.trim().toLowerCase() === 'noack') {
          noAck = eventId;
          console.log(`INFO the script does not acknowledge this event, and waits for its retry ${JSON.stringify({ eventId })}`);
          return;
        }
        await ack();
        pass('5a', { team_id: body.team_id, eventId, channel_type: event.channel_type });
        await reachZelkova();
        await readEmail(event.user);
        await answer(event, 'direct message');
        return;
      }
      await ack();
      if (event.type === 'app_mention') {
        pass('5b', { team_id: body.team_id, eventId });
        await answer(event, 'mention');
      }
      return;
    }
    await ack();
    if (type === 'interactive' && body.type === 'block_actions') {
      const action = body.actions?.[0];
      pass('5e', { action_id: action?.action_id, user: body.user?.id, team: body.team?.id });
      if (action?.value === token(action.action_id === 'trial-yes' ? 'yes' : 'no')) pass('5f', { valueLength: action.value.length });
      else fail('5f', { valueLength: action?.value?.length });
      const thread = body.message?.thread_ts ?? body.message?.ts;
      await web.chat.postMessage({ channel: body.channel.id, thread_ts: thread, text: `Trial 0004: <@${body.user.id}> pressed ${action?.action_id}.` });
    }
  } catch (error) {
    console.log(`FAIL error ${JSON.stringify({ type, error: error.data?.error ?? error.message })}`);
  }
});

await reachZelkova();
try {
  const opened = await socket.start();
  const auth = await web.auth.test();
  pass('10a', { connected: opened.ok === true, team_id: auth.team_id, bot_user_id: auth.user_id });
  console.log('INFO now do the steps of README.md in Slack. Press Ctrl+C to stop and print the summary.');
} catch (error) {
  fail('10a', { error: error.data?.error ?? error.message });
  finish();
}
