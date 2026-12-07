import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';

import { ApiError } from '../api.js';
import { api } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading } from '../components.js';
import { formatTime } from '../format.js';
import { t } from '../messages.js';
import { Button } from '../ui/button.js';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';

interface Invitation {
  email: string;
  displayName: string;
  expiresAt: string;
}

function invitationPath(token: string): string {
  return `/auth/invite/${encodeURIComponent(token)}`;
}

/**
 * `/invite/<token>`: the invited person chooses a password or registers a passkey, and
 * identity starts a session. The passkey is the first credential of the account. An
 * owner or an administrator who chooses a password goes to `/enroll` first.
 */
export function InvitePage({ token }: { token: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const invitation = useQuery({
    queryKey: ['invitation', token],
    queryFn: ({ signal }) => api.request<Invitation>(invitationPath(token), { signal }),
    retry: false,
  });
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [mismatch, setMismatch] = useState(false);
  const [passkeyError, setPasskeyError] = useState<unknown>(null);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (pending) return;
    if (password !== confirm) {
      setMismatch(true);
      return;
    }
    setMismatch(false);
    setPending(true);
    setError(null);
    try {
      const accepted = await api.request<{ enroll?: boolean }>(invitationPath(token), { method: 'POST', body: { password } });
      queryClient.clear();
      // An owner or an administrator gets no session, and adds a passkey or TOTP at `/enroll`.
      await navigate({ to: accepted.enroll === true ? '/enroll' : '/', replace: true });
    } catch (caught) {
      setError(caught);
      setPending(false);
    }
  };

  const acceptWithPasskey = async (): Promise<void> => {
    if (pending) return;
    setPending(true);
    setError(null);
    setPasskeyError(null);
    try {
      const context = encodeURIComponent(`invite:${token}`);
      const optionsJSON = await api.request<PublicKeyCredentialCreationOptionsJSON>(
        `/auth/passkey/generate-register-options?context=${context}`,
      );
      const response = await startRegistration({ optionsJSON });
      await api.request('/auth/passkey/verify-registration', { method: 'POST', body: { response, createSession: true } });
      queryClient.clear();
      await navigate({ to: '/', replace: true });
    } catch (caught) {
      setPasskeyError(caught);
      setPending(false);
    }
  };

  if (invitation.isPending) return <Loading />;
  if (invitation.isError) {
    const gone = invitation.error instanceof ApiError && (invitation.error.status === 404 || invitation.error.status === 400);
    return (
      <InviteFrame>
        {gone ? (
          <ErrorAlert>
            <p>{t('invite.invalid')}</p>
          </ErrorAlert>
        ) : (
          <ErrorMessage error={invitation.error} />
        )}
      </InviteFrame>
    );
  }

  return (
    <InviteFrame
      description={
        <>
          <p>{t('invite.intro', { name: invitation.data.displayName, email: invitation.data.email })}</p>
          <p>{t('invite.expires', { time: formatTime(invitation.data.expiresAt) ?? '' })}</p>
        </>
      }
    >
      <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
        <div className="grid gap-2">
          <Label htmlFor="invite-password">{t('invite.password')}</Label>
          <Input
            id="invite-password"
            type="password"
            name="password"
            autoComplete="new-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="invite-confirm">{t('invite.confirm')}</Label>
          <Input
            id="invite-confirm"
            type="password"
            name="confirm"
            autoComplete="new-password"
            required
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </div>
        <Button type="submit" disabled={pending}>
          {pending ? t('invite.pending') : t('invite.submit')}
        </Button>
      </form>
      <p className="my-3 text-center text-sm text-muted-foreground">{t('signIn.or')}</p>
      <Button type="button" variant="outline" className="w-full" disabled={pending} onClick={() => void acceptWithPasskey()}>
        {t('invite.passkey')}
      </Button>
      {mismatch && (
        <ErrorAlert>
          <p>{t('invite.mismatch')}</p>
        </ErrorAlert>
      )}
      {error !== null && <ErrorMessage error={error} />}
      {passkeyError !== null &&
        (passkeyError instanceof ApiError && passkeyError.status === 404 ? (
          <ErrorAlert>
            <p>{t('invite.invalid')}</p>
          </ErrorAlert>
        ) : passkeyError instanceof ApiError && (passkeyError.status === 0 || passkeyError.status >= 429) ? (
          <ErrorMessage error={passkeyError} />
        ) : (
          <ErrorAlert>
            <p>{t('invite.passkeyFailed')}</p>
          </ErrorAlert>
        ))}
    </InviteFrame>
  );
}

/** The card of the invitation page, with the title and an optional description. */
function InviteFrame({ description, children }: { description?: ReactNode; children: ReactNode }) {
  return (
    <main className="mx-auto max-w-md p-4 pt-16">
      <Card>
        <CardHeader>
          <CardTitle>
            <h1 className="text-xl">{t('invite.title')}</h1>
          </CardTitle>
          {description !== undefined && <CardDescription>{description}</CardDescription>}
        </CardHeader>
        <CardContent>{children}</CardContent>
      </Card>
    </main>
  );
}
