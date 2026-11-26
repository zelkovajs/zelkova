import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { FormEvent } from 'react';

import { ApiError } from '../api.js';
import { api } from '../client.js';
import { ErrorMessage } from '../components.js';
import { t } from '../messages.js';
import { safeReturnPath } from '../return-path.js';

/** `/sign-in`: password sign-in through Better Auth's `POST /auth/sign-in/email`. */
export function SignInPage({ returnPath }: { returnPath: string | undefined }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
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
    <main className="narrow">
      <h1>{t('signIn.title')}</h1>
      <form onSubmit={(event) => void submit(event)}>
        <label>
          {t('signIn.email')}
          <input type="email" name="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          {t('signIn.password')}
          <input
            type="password"
            name="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <button type="submit" disabled={pending}>
          {pending ? t('signIn.pending') : t('signIn.submit')}
        </button>
      </form>
      {error !== null &&
        (error instanceof ApiError && error.status === 401 ? (
          <div className="error" role="alert">
            <p>{t('signIn.failed')}</p>
          </div>
        ) : (
          <ErrorMessage error={error} />
        ))}
    </main>
  );
}
