import { ApiError, FINISHED, request, safeReturnPath } from './api.js';
import type { Invitation, Me, RunView, StartableWorkflow, StartableWorkflowList } from './api.js';

// The example console has five pages: `/sign-in`, `/invite/<token>`, `/enroll`, `/`
// and `/runs/<id>`. The web server sends `index.html` for each path that it does not
// reserve, so this file routes the pages in the browser.
//
// The console never writes HTML from the API. Each value from the API goes into the
// page as text, because a run result can hold text that a model wrote.

const app = document.getElementById('app') as HTMLElement;

/** Makes an element with text or child elements. */
function h(tag: string, props: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElement {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

/** Makes a labelled field. */
function field(label: string, control: HTMLInputElement | HTMLTextAreaElement): HTMLElement {
  const id = `field-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  control.id = id;
  return h('div', {}, h('label', { for: id }, label), control);
}

function input(type: string, value = ''): HTMLInputElement {
  const element = h('input', { type, required: '' }) as HTMLInputElement;
  element.value = value;
  return element;
}

function show(...children: Node[]): void {
  app.replaceChildren(...children);
}

function alertBox(text: string): HTMLElement {
  return h('p', { role: 'alert' }, text);
}

/** Opens a console page without a page load. */
function go(path: string): void {
  history.pushState(null, '', path);
  void route();
}

/** Opens `/sign-in`, with the current path as `return`. */
function toSignIn(): void {
  const here = `${location.pathname}${location.search}`;
  go(`/sign-in?return=${encodeURIComponent(here)}`);
}

// #region guarded
/** Runs a page. A `401` from `/v1` opens `/sign-in`. Each other error shows as text. */
async function guarded(page: () => Promise<void>): Promise<void> {
  try {
    await page();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) toSignIn();
    else show(alertBox(error instanceof Error ? error.message : String(error)));
  }
}
// #endregion guarded

/** The page after sign-in: the `return` path of the page if it is safe, else `/`. */
function afterSignIn(): string {
  return safeReturnPath(new URLSearchParams(location.search).get('return'));
}

function signInPage(): void {
  const email = input('email');
  const password = input('password');
  const message = h('div');
  const form = h('form', {}, field('Email', email), field('Password', password), h('button', { type: 'submit' }, 'Sign in'), message);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void (async () => {
      // #region sign-in
      try {
        const answer = await request<{ twoFactorRedirect?: boolean }>('/auth/sign-in/email', {
          method: 'POST',
          body: { email: email.value, password: password.value },
        });
        // An account with two-factor sign-in has no session yet. It needs the code of the app.
        if (answer.twoFactorRedirect === true) codeStep();
        else go(afterSignIn());
      } catch (error) {
        // An owner or an administrator with no second factor adds one at `/enroll`.
        if (error instanceof ApiError && error.code === 'enrollment_required') go(`/enroll${location.search}`);
        else message.replaceChildren(alertBox(signInError(error)));
      }
      // #endregion sign-in
    })();
  });
  show(h('h1', {}, 'Sign in'), form);
}

function signInError(error: unknown): string {
  if (error instanceof ApiError && error.status === 401) return 'The email or the password is not correct.';
  if (error instanceof ApiError && error.code === 'passkey_required') return 'This account signs in with a passkey. The example console has no passkey sign-in.';
  return String(error);
}

/** The second step of a sign-in with two-factor sign-in: the code of the authenticator app. */
function codeStep(): void {
  const code = input('text');
  const message = h('div');
  const form = h('form', {}, field('Code', code), h('button', { type: 'submit' }, 'Continue'), message);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void request('/auth/two-factor/verify-totp', { method: 'POST', body: { code: code.value.trim() } })
      .then(() => go(afterSignIn()))
      .catch(() => message.replaceChildren(alertBox('The code is not correct, or the sign-in expired.')));
  });
  show(h('h1', {}, 'Sign in'), h('p', {}, 'Type the code from your authenticator app.'), form);
}

/**
 * `/enroll`: an owner or an administrator with no second factor adds an authenticator
 * app (TOTP). The enrollment cookie of the sign-in or of the invitation allows it. The
 * example shows the key as text. A console can also show it as a QR code.
 */
function enrollPage(): void {
  const password = input('password');
  const message = h('div');
  const form = h('form', {}, field('Password', password), h('button', { type: 'submit' }, 'Add an authenticator app'), message);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void request<{ totpURI: string; backupCodes: string[] }>('/auth/enroll/totp', { method: 'POST', body: { password: password.value } })
      .then(({ totpURI, backupCodes }) => enrollCodeStep(totpURI, backupCodes))
      .catch((error: unknown) => enrollError(error, message));
  });
  show(h('h1', {}, 'Add a second factor'), h('p', {}, 'An owner or an administrator needs an authenticator app. Type your password.'), form);
}

function enrollCodeStep(totpURI: string, backupCodes: readonly string[]): void {
  const code = input('text');
  const message = h('div');
  const form = h('form', {}, field('Code', code), h('button', { type: 'submit' }, 'Confirm'), message);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    // The first right code adds the factor and starts the session.
    void request('/auth/enroll/totp/verify', { method: 'POST', body: { code: code.value.trim() } })
      .then(() => go(afterSignIn()))
      .catch((error: unknown) => enrollError(error, message));
  });
  show(
    h('h1', {}, 'Add a second factor'),
    h('p', {}, 'Add this key to your authenticator app. Then type the code from the app.'),
    h('p', { 'data-totp-key': '' }, new URL(totpURI).searchParams.get('secret') ?? ''),
    h('p', {}, `Keep these backup codes in a safe place: ${backupCodes.join(' ')}`),
    form,
  );
}

/** A missing or expired enrollment opens `/sign-in`. Each other error shows as text. */
function enrollError(error: unknown, message: HTMLElement): void {
  if (error instanceof ApiError && error.code === 'enrollment_expired') go('/sign-in');
  else message.replaceChildren(alertBox(error instanceof Error ? error.message : String(error)));
}

async function invitePage(token: string): Promise<void> {
  const path = `/auth/invite/${encodeURIComponent(token)}`;
  let invitation: Invitation;
  try {
    invitation = await request<Invitation>(path);
  } catch {
    show(h('h1', {}, 'Invitation'), alertBox('This invitation does not exist, or it was used, or it expired.'));
    return;
  }
  const password = input('password');
  const message = h('div');
  const form = h('form', {}, field('New password', password), h('button', { type: 'submit' }, 'Accept and sign in'), message);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    // An owner or an administrator gets no session, and adds a second factor at `/enroll`.
    void request<{ enroll?: boolean }>(path, { method: 'POST', body: { password: password.value } })
      .then((answer) => go(answer.enroll === true ? '/enroll' : '/'))
      .catch((error: unknown) => message.replaceChildren(alertBox(String(error))));
  });
  show(h('h1', {}, 'Invitation'), h('p', {}, `${invitation.displayName} (${invitation.email})`), form);
}

/** Home: the signed-in person, and a form to start each workflow that the person can start. */
async function homePage(): Promise<void> {
  const me = await request<Me>('/v1/me');
  const { items } = await request<StartableWorkflowList>('/v1/workflows');
  const signOut = h('button', { type: 'button' }, 'Sign out');
  signOut.addEventListener('click', () => {
    void request('/auth/sign-out', { method: 'POST', body: {} }).then(() => go('/sign-in'));
  });
  const list = h('section', { 'aria-label': 'Workflows' }, ...items.map(workflowForm));
  if (items.length === 0) list.append(h('p', {}, 'You cannot start a workflow.'));
  show(h('h1', {}, 'Workflows'), h('p', {}, `Signed in as ${me.account.displayName}. `, signOut), list);
}

/** A form that starts a run. The input is JSON, so the form fits each input schema. */
function workflowForm(workflow: StartableWorkflow): HTMLElement {
  const json = h('textarea', { required: '' }) as HTMLTextAreaElement;
  json.value = '{}';
  const message = h('div');
  const form = h(
    'form',
    { 'aria-label': workflow.name },
    h('h2', {}, workflow.name),
    h('p', {}, workflow.description),
    field(`Input of ${workflow.name}`, json),
    h('button', { type: 'submit' }, `Start ${workflow.name}`),
    message,
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    let value: unknown;
    try {
      value = JSON.parse(json.value);
    } catch {
      message.replaceChildren(alertBox('The input is not valid JSON.'));
      return;
    }
    void guarded(async () => {
      // #region start-run
      // One key for each submission. The server then starts one run, also after a retry.
      const run = await request<RunView>(`/v1/workflows/${encodeURIComponent(workflow.name)}/runs`, {
        method: 'POST',
        body: { input: value },
        headers: { 'Idempotency-Key': crypto.randomUUID() },
      });
      go(`/runs/${encodeURIComponent(run.id)}`);
      // #endregion start-run
    });
  });
  return form;
}

// #region follow-run
/** The run page. It waits on the server until the status changes, and stops when the run finishes. */
async function runPage(id: string): Promise<void> {
  const path = `/v1/runs/${encodeURIComponent(id)}`;
  let run = await request<RunView>(path);
  for (;;) {
    const status = h('p', {}, 'Status: ', h('strong', { 'data-run-status': run.status }, run.status));
    const parts: Node[] = [h('h1', {}, `Run of ${run.workflow}`), status];
    if (run.result !== undefined) parts.push(h('h2', {}, 'Result'), h('pre', { 'aria-label': 'Result' }, JSON.stringify(run.result, null, 2)));
    if (run.error !== undefined) parts.push(alertBox(`${run.error.code}: ${run.error.message}`));
    const back = h('a', { href: '/' }, 'Back to the workflows');
    parts.push(h('p', {}, back));
    show(...parts);
    if (FINISHED.includes(run.status) || location.pathname !== `/runs/${encodeURIComponent(id)}`) return;
    // The server answers when the status is no longer `status`, or after 30 seconds.
    run = await request<RunView>(`${path}?wait=30&status=${run.status}`);
  }
}
// #endregion follow-run

async function route(): Promise<void> {
  const path = location.pathname;
  if (path === '/sign-in') return signInPage();
  if (path.startsWith('/invite/')) return invitePage(decodeURIComponent(path.slice('/invite/'.length)));
  if (path === '/enroll') return enrollPage();
  if (path.startsWith('/runs/')) return guarded(() => runPage(decodeURIComponent(path.slice('/runs/'.length))));
  if (path === '/') return guarded(homePage);
  show(h('h1', {}, 'Not found'), h('p', {}, h('a', { href: '/' }, 'Back to the workflows')));
}

// A click on a link of the console opens the page without a page load.
document.addEventListener('click', (event) => {
  const link = (event.target as Element).closest('a');
  if (link === null || link.origin !== location.origin) return;
  event.preventDefault();
  go(link.pathname);
});
window.addEventListener('popstate', () => void route());
void route();
