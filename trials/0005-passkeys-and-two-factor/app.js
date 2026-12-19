// Trial 0005: the pages of the console for passkeys and two-factor.
// The page calls only /auth, with JSON bodies and the session cookie.
// `SimpleWebAuthnBrowser` comes from /assets/webauthn.js (@simplewebauthn/browser 13.3.0).
/* global document, window, location */
const { startRegistration, startAuthentication } = window.SimpleWebAuthnBrowser;

// Each violation of the Content-Security-Policy. checks.mjs reads this list.
window.cspViolations = [];
document.addEventListener('securitypolicyviolation', (event) => {
  window.cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
});

const $ = (id) => document.getElementById(id);
const status = (text) => {
  $('status').textContent = text;
};

async function call(method, path, body) {
  const response = await fetch(`/auth${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

/** The signed query of an OAuth authorization, or undefined. The page `/sign-in` gets it with `sig`. */
const oauthQuery = new URLSearchParams(location.search).has('sig') ? location.search.slice(1) : undefined;

/** After a sign-in: the OAuth redirect, else /account. */
function done(result) {
  if (result.data?.redirect === true && typeof result.data.url === 'string') {
    location.href = result.data.url;
    return;
  }
  location.href = '/account';
}

function failed(what, result) {
  if (result.data?.code === 'enrollment_required' || result.data?.code === 'passkey_required' || result.data?.enroll === true) {
    location.href = '/enroll';
    return;
  }
  status(`${what} failed: ${result.status} ${result.data?.code ?? ''} ${result.data?.message ?? ''}`);
}

/** Registers a passkey. `context` is `invite:<token>`, `enroll` or undefined (a signed-in person). */
async function registerPasskey(context) {
  const query = context === undefined ? '' : `?context=${encodeURIComponent(context)}`;
  const options = await call('GET', `/passkey/generate-register-options${query}`);
  if (options.status !== 200) return failed('Passkey options', options);
  let response;
  try {
    response = await startRegistration({ optionsJSON: options.data });
  } catch (error) {
    return status(`Passkey registration failed in the browser: ${error.name}: ${error.message}`);
  }
  const verified = await call('POST', '/passkey/verify-registration', {
    response,
    name: 'trial passkey',
    createSession: context !== undefined,
  });
  if (verified.status !== 200) return failed('Passkey registration', verified);
  status('Passkey registered.');
  if (context !== undefined) done(verified);
  else await showAccount();
}

async function showSignIn() {
  $('sign-in').hidden = false;
  status(oauthQuery ? 'Sign in to continue the authorization.' : 'Sign in.');
  $('password-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await call('POST', '/sign-in/email', { email: $('email').value, password: $('password').value, oauth_query: oauthQuery });
    if (result.status !== 200) return failed('Sign-in', result);
    if (result.data?.twoFactorRedirect) {
      $('totp-form').hidden = false;
      return status('Enter the TOTP code.');
    }
    done(result);
  });
  // Decision 0003: the TOTP step must carry `oauth_query` too.
  const second = async (path) => {
    const result = await call('POST', path, { code: $('totp-code').value.trim(), oauth_query: oauthQuery });
    if (result.status !== 200) return failed('The second factor', result);
    done(result);
  };
  $('totp-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void second('/two-factor/verify-totp');
  });
  $('backup-submit').addEventListener('click', () => void second('/two-factor/verify-backup-code'));
  $('passkey-sign-in').addEventListener('click', async () => {
    const options = await call('GET', '/passkey/generate-authenticate-options');
    if (options.status !== 200) return failed('Passkey options', options);
    let response;
    try {
      response = await startAuthentication({ optionsJSON: options.data });
    } catch (error) {
      return status(`Passkey sign-in failed in the browser: ${error.name}: ${error.message}`);
    }
    const result = await call('POST', '/passkey/verify-authentication', { response, oauth_query: oauthQuery });
    if (result.status !== 200) return failed('Passkey sign-in', result);
    done(result);
  });
}

async function showInvite(token) {
  $('invite').hidden = false;
  const invitation = await call('GET', `/invite/${token}`);
  if (invitation.status !== 200) return status('The invitation is unknown, used or expired.');
  $('invite-who').textContent = `${invitation.data.displayName} <${invitation.data.email}>, role ${invitation.data.role}`;
  status('Choose a passkey or a password.');
  $('invite-passkey').addEventListener('click', () => void registerPasskey(`invite:${token}`));
  $('invite-password-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await call('POST', `/invite/${token}`, { password: $('invite-password').value });
    if (result.status !== 200 || result.data?.enroll) return failed('The invitation', result);
    done(result);
  });
}

function showEnroll() {
  $('enroll').hidden = false;
  status('Enroll a passkey or TOTP.');
  $('enroll-passkey').addEventListener('click', () => void registerPasskey('enroll'));
  $('enroll-totp-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await call('POST', '/enroll/totp', { password: $('enroll-password').value });
    if (result.status !== 200) return failed('TOTP setup', result);
    const uri = new URL(result.data.totpURI);
    $('totp-secret').textContent = uri.searchParams.get('secret');
    $('totp-uri').textContent = result.data.totpURI;
    $('backup-codes').textContent = result.data.backupCodes.join(' ');
    // A QR code must not be a `data:` image: `img-src` falls back to `default-src 'self'`.
    // A canvas or an SVG element is allowed. The trial draws only a placeholder.
    $('totp-canvas').getContext('2d').fillRect(0, 0, 4, 4);
    $('totp-setup').hidden = false;
    status('Add the key to your authenticator app, then enter the first code.');
  });
  $('enroll-totp-verify-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await call('POST', '/enroll/totp/verify', { code: $('enroll-code').value.trim(), oauth_query: oauthQuery });
    if (result.status !== 200) return failed('The TOTP code', result);
    done(result);
  });
}

async function showAccount() {
  const session = await call('GET', '/get-session');
  if (session.status !== 200 || session.data === null) {
    location.href = '/sign-in';
    return;
  }
  $('account').hidden = false;
  $('account-who').textContent = `Signed in as ${session.data.user.email}`;
  const passkeys = await call('GET', '/passkey/list-user-passkeys');
  $('passkey-count').textContent = String(passkeys.data?.length ?? 0);
  $('totp-state').textContent = session.data.user.twoFactorEnabled ? 'on' : 'off';
  status(`Signed in as ${session.data.user.email}.`);
}

function wireAccount() {
  $('add-passkey').addEventListener('click', () => void registerPasskey(undefined));
  $('sign-out').addEventListener('click', async () => {
    await call('POST', '/sign-out', {});
    location.href = '/sign-in';
  });
}

const path = location.pathname;
if (path === '/sign-in') await showSignIn();
else if (path.startsWith('/invite/')) await showInvite(path.slice('/invite/'.length));
else if (path === '/enroll') showEnroll();
else if (path === '/consent') {
  $('consent').hidden = false;
  $('consent-client').textContent = new URLSearchParams(location.search).get('client_id') ?? '';
  status('Consent page.');
} else {
  wireAccount();
  await showAccount();
}
