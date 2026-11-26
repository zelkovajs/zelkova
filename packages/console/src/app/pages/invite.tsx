import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { FormEvent } from 'react';

import { ApiError } from '../api.js';
import { api } from '../client.js';
import { ErrorMessage, Loading } from '../components.js';
import { formatTime } from '../format.js';
import { t } from '../messages.js';

interface Invitation {
  email: string;
  displayName: string;
  expiresAt: string;
}

function invitationPath(token: string): string {
  return `/auth/invite/${encodeURIComponent(token)}`;
}

/** `/invite/<token>`: the invited person chooses a password, and identity starts a session. */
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
      await api.request(invitationPath(token), { method: 'POST', body: { password } });
      queryClient.clear();
      await navigate({ to: '/', replace: true });
    } catch (caught) {
      setError(caught);
      setPending(false);
    }
  };

  if (invitation.isPending) return <Loading />;
  if (invitation.isError) {
    const gone = invitation.error instanceof ApiError && (invitation.error.status === 404 || invitation.error.status === 400);
    return (
      <main className="narrow">
        <h1>{t('invite.title')}</h1>
        {gone ? (
          <div className="error" role="alert">
            <p>{t('invite.invalid')}</p>
          </div>
        ) : (
          <ErrorMessage error={invitation.error} />
        )}
      </main>
    );
  }

  return (
    <main className="narrow">
      <h1>{t('invite.title')}</h1>
      <p>{t('invite.intro', { name: invitation.data.displayName, email: invitation.data.email })}</p>
      <p className="muted">{t('invite.expires', { time: formatTime(invitation.data.expiresAt) ?? '' })}</p>
      <form onSubmit={(event) => void submit(event)}>
        <label>
          {t('invite.password')}
          <input type="password" name="password" autoComplete="new-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <label>
          {t('invite.confirm')}
          <input type="password" name="confirm" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </label>
        <button type="submit" disabled={pending}>
          {pending ? t('invite.pending') : t('invite.submit')}
        </button>
      </form>
      {mismatch && (
        <div className="error" role="alert">
          <p>{t('invite.mismatch')}</p>
        </div>
      )}
      {error !== null && <ErrorMessage error={error} />}
    </main>
  );
}
