import { startAuthentication } from '@simplewebauthn/browser';
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { FormEvent } from 'react';

import { ApiError } from '../api.js';
import { api } from '../client.js';
import { ErrorAlert, ErrorMessage } from '../components.js';
import { t } from '../messages.js';
import { INVALID_SIGNATURE, NoRedirectError, isSafeRedirect, redirectUrlOf, signedQuery } from '../oauth.js';
import { safeReturnPath } from '../return-path.js';
import { Button } from '../ui/button.js';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';

/** The action that failed: the password, the code of the TOTP step, or the passkey. */
type Source = 'password' | 'code' | 'passkey';

/** Tells if a sign-in answer asks for the code of the TOTP step. */
function asksForCode(response: unknown): boolean {
  return typeof response === 'object' && response !== null && (response as { twoFactorRedirect?: unknown }).twoFactorRedirect === true;
}

/**
 * `/sign-in`: a password through `POST /auth/sign-in/email`, then a TOTP code or a
 * backup code if the account has two-factor sign-in, or a passkey. The OAuth
 * authorization of an MCP client sends a person here with a signed query. The last
 * request of each path then holds that query as `oauth_query`, and the page opens the
 * URL of the response: `/consent` or the client. Each other sign-in opens `return` if it
 * is a safe path. An owner or an administrator with no factor goes to `/enroll`, and one
 * with a passkey and no TOTP gets a message that asks for the passkey.
 */
export function SignInPage({ returnPath }: { returnPath: string | undefined }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [oauthQuery] = useState(() => signedQuery('/sign-in'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [step, setStep] = useState<'password' | 'code'>('password');
  const [backup, setBackup] = useState(false);
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ source: Source; caught: unknown } | null>(null);

  /** Sends one request of a sign-in path. A session ends the path. */
  const send = async (path: string, body: Record<string, unknown>): Promise<void> => {
    const response = await api.request<unknown>(path, {
      method: 'POST',
      body: oauthQuery === undefined ? body : { ...body, oauth_query: oauthQuery },
    });
    if (asksForCode(response)) {
      setStep('code');
      setPending(false);
      return;
    }
    if (oauthQuery !== undefined) {
      const url = redirectUrlOf(response);
      if (url === undefined || !isSafeRedirect(url, window.location.href)) {
        throw new NoRedirectError('The sign-in gave no URL to open.');
      }
      // `/consent` reads the signed query of its first page load, so this is a full page load.
      window.location.assign(url);
      return;
    }
    // The data of an earlier session must not show for the new session.
    queryClient.clear();
    await navigate({ href: safeReturnPath(returnPath), replace: true });
  };

  const run = async (source: Source, work: () => Promise<void>): Promise<void> => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await work();
    } catch (caught) {
      setError({ source, caught });
      setPending(false);
    }
  };

  /**
   * Opens `/enroll` with the same query. The signed query needs a full page load, because
   * `/enroll` reads the query of its first page load.
   */
  const enroll = async (): Promise<void> => {
    if (oauthQuery !== undefined) {
      window.location.assign(`/enroll?${oauthQuery}`);
      return;
    }
    await navigate({ to: '/enroll', search: returnPath === undefined ? {} : { return: returnPath }, replace: true });
  };

  const submitPassword = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void run('password', async () => {
      try {
        await send('/auth/sign-in/email', { email, password });
      } catch (caught) {
        // An owner or an administrator with no factor got the enrollment cookie.
        if (!(caught instanceof ApiError && caught.code === 'enrollment_required')) throw caught;
        await enroll();
      }
    });
  };

  const submitCode = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void run('code', () => send(backup ? '/auth/two-factor/verify-backup-code' : '/auth/two-factor/verify-totp', { code: code.trim() }));
  };

  const signInWithPasskey = (): void => {
    void run('passkey', async () => {
      const optionsJSON = await api.request<PublicKeyCredentialRequestOptionsJSON>('/auth/passkey/generate-authenticate-options');
      const response = await startAuthentication({ optionsJSON });
      await send('/auth/passkey/verify-authentication', { response });
    });
  };

  return (
    <main className="mx-auto max-w-md p-4 pt-16">
      <Card>
        <CardHeader>
          <CardTitle>
            <h1 className="text-xl">{t('signIn.title')}</h1>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {step === 'password' ? (
            <>
              <form className="grid gap-4" onSubmit={submitPassword}>
                <div className="grid gap-2">
                  <Label htmlFor="sign-in-email">{t('signIn.email')}</Label>
                  <Input
                    id="sign-in-email"
                    type="email"
                    name="email"
                    autoComplete="username"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="sign-in-password">{t('signIn.password')}</Label>
                  <Input
                    id="sign-in-password"
                    type="password"
                    name="password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </div>
                <Button type="submit" disabled={pending}>
                  {pending ? t('signIn.pending') : t('signIn.submit')}
                </Button>
              </form>
              <p className="my-3 text-center text-sm text-muted-foreground">{t('signIn.or')}</p>
              <Button type="button" variant="outline" className="w-full" disabled={pending} onClick={signInWithPasskey}>
                {t('signIn.passkey')}
              </Button>
            </>
          ) : (
            <form className="grid gap-4" onSubmit={submitCode}>
              <p className="text-sm">{backup ? t('signIn.backupIntro') : t('signIn.codeIntro')}</p>
              <div className="grid gap-2">
                <Label htmlFor="sign-in-code">{backup ? t('signIn.backupCode') : t('signIn.code')}</Label>
                <Input
                  id="sign-in-code"
                  name="code"
                  autoComplete="one-time-code"
                  inputMode={backup ? 'text' : 'numeric'}
                  required
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              </div>
              <Button type="submit" disabled={pending}>
                {pending ? t('signIn.pending') : t('signIn.codeSubmit')}
              </Button>
              <div className="flex flex-wrap justify-between gap-2">
                <Button type="button" variant="link" className="px-0" onClick={() => { setBackup(!backup); setCode(''); }}>
                  {backup ? t('signIn.useApp') : t('signIn.useBackup')}
                </Button>
                <Button type="button" variant="link" className="px-0" onClick={() => { setStep('password'); setCode(''); setError(null); }}>
                  {t('signIn.restart')}
                </Button>
              </div>
            </form>
          )}
          {error !== null && <SignInError source={error.source} caught={error.caught} />}
        </CardContent>
      </Card>
    </main>
  );
}

function SignInError({ source, caught }: { source: Source; caught: unknown }) {
  const message =
    caught instanceof ApiError && caught.code === INVALID_SIGNATURE
      ? t('signIn.oauthExpired')
      : caught instanceof ApiError && caught.code === 'passkey_required'
        ? t('signIn.passkeyRequired')
      : caught instanceof NoRedirectError
        ? t('signIn.oauthNoRedirect')
        : caught instanceof ApiError && (caught.status === 0 || caught.status >= 429)
          ? null
          : source === 'passkey'
            ? // The browser refused or cancelled the ceremony, or the server did not know the passkey.
              t('signIn.passkeyFailed')
            : caught instanceof ApiError && caught.status === 401
              ? source === 'code'
                ? t('signIn.codeFailed')
                : t('signIn.failed')
              : null;
  if (message === null) return <ErrorMessage error={caught} />;
  return (
    <ErrorAlert>
      <p>{message}</p>
    </ErrorAlert>
  );
}
