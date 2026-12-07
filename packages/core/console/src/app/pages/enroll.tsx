import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';
import { BackupCodes, QrCode } from './account-security.js';

/** The code of `/auth/enroll/*` and of a passkey registration for a missing, expired or used enrollment cookie. */
const ENROLLMENT_EXPIRED = 'enrollment_expired';

/** The action that failed: the passkey, the password of the TOTP step, or the first code. */
type Source = 'passkey' | 'password' | 'code';

/**
 * `/enroll`: an owner or an administrator with no factor adds a passkey or TOTP, with the
 * enrollment cookie of `/sign-in` or `/invite/<token>`. The last request starts the
 * session. The page keeps the query of `/sign-in`: `return`, or the signed OAuth query.
 * With the signed query, the last request holds it as `oauth_query`, and the page opens
 * the URL of the response. A missing or expired enrollment opens `/sign-in`.
 */
export function EnrollPage({ returnPath }: { returnPath: string | undefined }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [oauthQuery] = useState(() => signedQuery('/enroll'));
  const [password, setPassword] = useState('');
  const [setup, setSetup] = useState<{ totpURI: string; backupCodes: string[] } | null>(null);
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ source: Source; caught: unknown } | null>(null);

  /** Sends the last request. Its response sets the session cookie. */
  const finish = async (path: string, body: Record<string, unknown>): Promise<void> => {
    const response = await api.request<unknown>(path, {
      method: 'POST',
      body: oauthQuery === undefined ? body : { ...body, oauth_query: oauthQuery },
    });
    if (oauthQuery !== undefined) {
      const url = redirectUrlOf(response);
      if (url === undefined || !isSafeRedirect(url, window.location.href)) {
        throw new NoRedirectError('The enrollment gave no URL to open.');
      }
      // `/consent` reads the signed query of its first page load, so this is a full page load.
      window.location.assign(url);
      return;
    }
    queryClient.clear();
    await navigate({ href: safeReturnPath(returnPath), replace: true });
  };

  /** Opens `/sign-in` with the same query. */
  const signInAgain = async (): Promise<void> => {
    if (oauthQuery !== undefined) {
      window.location.assign(`/sign-in?${oauthQuery}`);
      return;
    }
    await navigate({ to: '/sign-in', search: returnPath === undefined ? {} : { return: returnPath }, replace: true });
  };

  const run = async (source: Source, work: () => Promise<void>): Promise<void> => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await work();
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === ENROLLMENT_EXPIRED) {
        await signInAgain();
        return;
      }
      setError({ source, caught });
      setPending(false);
    }
  };

  const addPasskey = (): void => {
    void run('passkey', async () => {
      const optionsJSON = await api.request<PublicKeyCredentialCreationOptionsJSON>('/auth/passkey/generate-register-options?context=enroll');
      const response = await startRegistration({ optionsJSON });
      await finish('/auth/passkey/verify-registration', { response, createSession: true });
    });
  };

  const startTotp = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void run('password', async () => {
      const result = await api.request<{ totpURI: string; backupCodes: string[] }>('/auth/enroll/totp', {
        method: 'POST',
        body: { password },
      });
      setPassword('');
      setSetup(result);
      setPending(false);
    });
  };

  const confirmCode = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void run('code', () => finish('/auth/enroll/totp/verify', { code: code.trim() }));
  };

  return (
    <main className="mx-auto max-w-xl p-4 pt-16">
      <Card>
        <CardHeader>
          <CardTitle>
            <h1 className="text-xl">{t('enroll.title')}</h1>
          </CardTitle>
          <CardDescription>{t('enroll.intro')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {setup === null ? (
            <>
              <Button type="button" disabled={pending} onClick={addPasskey}>
                {t('enroll.passkey')}
              </Button>
              <p className="text-center text-sm text-muted-foreground">{t('signIn.or')}</p>
              <form className="grid gap-4" onSubmit={startTotp}>
                <p className="text-sm">{t('enroll.totpIntro')}</p>
                <div className="grid gap-2">
                  <Label htmlFor="enroll-password">{t('security.password')}</Label>
                  <Input
                    id="enroll-password"
                    type="password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </div>
                <Button type="submit" variant="outline" disabled={pending}>
                  {pending ? t('security.pending') : t('enroll.totpStart')}
                </Button>
              </form>
            </>
          ) : (
            <>
              <p className="text-sm">{t('security.scan')}</p>
              <QrCode text={setup.totpURI} />
              <dl className="grid gap-1 text-sm">
                <dt className="text-muted-foreground">{t('security.key')}</dt>
                <dd className="font-mono break-all" data-totp-key="">
                  {new URL(setup.totpURI).searchParams.get('secret')}
                </dd>
              </dl>
              <BackupCodes codes={setup.backupCodes} />
              <form className="flex flex-wrap items-end gap-2" onSubmit={confirmCode}>
                <div className="grid gap-2">
                  <Label htmlFor="enroll-code">{t('security.code')}</Label>
                  <Input
                    id="enroll-code"
                    autoComplete="one-time-code"
                    inputMode="numeric"
                    required
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                </div>
                <Button type="submit" disabled={pending}>
                  {pending ? t('security.pending') : t('security.confirmCode')}
                </Button>
              </form>
            </>
          )}
          {error !== null && <EnrollError source={error.source} caught={error.caught} />}
        </CardContent>
      </Card>
    </main>
  );
}

function EnrollError({ source, caught }: { source: Source; caught: unknown }) {
  const message =
    caught instanceof ApiError && caught.code === INVALID_SIGNATURE
      ? t('signIn.oauthExpired')
      : caught instanceof NoRedirectError
        ? t('signIn.oauthNoRedirect')
        : caught instanceof ApiError && (caught.status === 0 || caught.status >= 429)
          ? null
          : source === 'passkey'
            ? // The browser refused or cancelled the ceremony, or the server refused the passkey.
              t('enroll.passkeyFailed')
            : caught instanceof ApiError && caught.code === 'INVALID_PASSWORD'
              ? t('security.passwordFailed')
              : caught instanceof ApiError && caught.code === 'INVALID_CODE'
                ? t('security.codeFailed')
                : null;
  if (message === null) return <ErrorMessage error={caught} />;
  return (
    <ErrorAlert>
      <p>{message}</p>
    </ErrorAlert>
  );
}
