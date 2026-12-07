// Trial 0005: the manual run with a real browser, a real authenticator and a real
// authenticator app. README.md states the steps.
//
// Run: node manual.mjs
// Environment: PORT (default 8080), PUBLIC_URL (default http://localhost:<PORT>).
// The script prints one PASS line for each part that the person completes, and a
// summary at the end or at Ctrl+C. The log holds no password, code, token or cookie.
import { startServer } from './lib.mjs';

const port = Number(process.env.PORT ?? '8080');
const publicUrl = (process.env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');

const parts = new Map([
  ['M1', 'the owner accepts the invitation with a passkey of a real authenticator'],
  ['M2', 'the owner signs in again with the passkey'],
  ['M3', 'the administrator sets a password and gets no session (403 or enroll)'],
  ['M4', 'the administrator enrolls TOTP with a real authenticator app'],
  ['M5', 'the administrator signs in with the password and a TOTP code'],
  ['M6', 'the administrator signs in with the password and a backup code'],
]);
const passed = new Set();
function pass(part, detail) {
  if (passed.has(part)) return;
  passed.add(part);
  console.log(`PASS ${part}: ${parts.get(part)}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
  if (passed.size === parts.size) finish();
}

let server;
const log = (event, data = {}) => {
  if (event === 'auth') {
    const { method, path, status } = data;
    if (method === 'POST' && path === '/auth/passkey/verify-authentication' && status === 200 && passed.has('M1')) pass('M2');
    if (method === 'POST' && path === '/auth/two-factor/verify-totp' && status === 200) pass('M5');
    if (method === 'POST' && path === '/auth/two-factor/verify-backup-code' && status === 200) pass('M6');
    if (status >= 400) console.log(`INFO ${method} ${path} answered ${status}`);
    return;
  }
  console.log(`INFO ${event} ${JSON.stringify(data)}`);
  if (event === 'invitation.accepted' && data.with === 'passkey' && data.role === 'owner') {
    void server.pg.query('select device_type, backed_up, transports, aaguid from auth_passkeys order by created_at desc limit 1')
      .then(({ rows }) => pass('M1', rows[0]));
  }
  if (event === 'invitation.accepted' && data.with === 'password' && data.role === 'admin') pass('M3');
  if (event === 'session.refused') pass('M3');
  if (event === 'enrollment.done' && data.with === 'totp') pass('M4');
};

server = await startServer({ publicUrl, ports: [port], log });
const owner = server.invite('owner@example.com', 'Olivia Owner', 'owner');
const admin = server.invite('admin@example.com', 'Adam Admin', 'admin');

console.log(`INFO the trial server listens on http://127.0.0.1:${port}, with server.publicUrl ${publicUrl}`);
console.log(`INFO RP ID ${new URL(publicUrl).hostname}, allowed origin ${new URL(publicUrl).origin}`);
console.log('Open each URL in a real browser, in this order:');
console.log(`  1. the owner:         ${publicUrl}/invite/${owner.token}`);
console.log(`  2. the administrator: ${publicUrl}/invite/${admin.token}`);

let finished = false;
function finish() {
  if (finished) return;
  finished = true;
  for (const [part, text] of parts) if (!passed.has(part)) console.log(`FAIL ${part}: ${text} (not done)`);
  console.log(passed.size === parts.size ? 'RESULT: all parts passed' : `RESULT: ${parts.size - passed.size} part(s) not done`);
  void server.close().then(() => process.exit(passed.size === parts.size ? 0 : 1));
}
process.on('SIGINT', finish);
