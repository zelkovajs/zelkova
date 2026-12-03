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

/**
 * `/sign-in`: password sign-in through Better Auth's `POST /auth/sign-in/email`.
 * The OAuth authorization of an MCP client sends a person here with a signed query.
 * The page then sends that query as `oauth_query`, and opens the URL of the response:
 * `/consent` or the client. Each other sign-in opens `return` if it is a safe path.
 */
export function SignInPage({ returnPath }: { returnPath: string | undefined }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [oauthQuery] = useState(() => signedQuery('/sign-in'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      if (oauthQuery !== undefined) {
        const response = await api.request<unknown>('/auth/sign-in/email', {
          method: 'POST',
          body: { email, password, oauth_query: oauthQuery },
        });
        const url = redirectUrlOf(response);
        if (url === undefined || !isSafeRedirect(url, window.location.href)) {
          throw new NoRedirectError('The sign-in gave no URL to open.');
        }
        // `/consent` reads the signed query of its first page load, so this is a full page load.
        window.location.assign(url);
        return;
      }
      await api.request('/auth/sign-in/email', { method: 'POST', body: { email, password } });
      // The data of an earlier session must not show for the new session.
      queryClient.clear();
      await navigate({ href: safeReturnPath(returnPath), replace: true });
    } catch (caught) {
      setError(caught);
      setPending(false);
    }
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
          <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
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
          {error !== null &&
            (error instanceof ApiError && error.status === 401 ? (
              <ErrorAlert>
                <p>{t('signIn.failed')}</p>
              </ErrorAlert>
            ) : error instanceof ApiError && error.code === INVALID_SIGNATURE ? (
              <ErrorAlert>
                <p>{t('signIn.oauthExpired')}</p>
              </ErrorAlert>
            ) : error instanceof NoRedirectError ? (
              <ErrorAlert>
                <p>{t('signIn.oauthNoRedirect')}</p>
              </ErrorAlert>
            ) : (
              <ErrorMessage error={error} />
            ))}
        </CardContent>
      </Card>
    </main>
  );
}
