import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';

import { ApiError } from '../api.js';
import type { LinkChallenge, LinkCode } from '../api.js';
import { api, linkChallengePath } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle } from '../components.js';
import { formatTime } from '../format.js';
import { t } from '../messages.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Button } from '../ui/button.js';

/** Identity answers `404` for a token that is unknown, expired or used. */
function isGone(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

function Gone() {
  return (
    <ErrorAlert>
      <p>{t('link.gone')}</p>
    </ErrorAlert>
  );
}

/**
 * `/link/<token>`: the person confirms that the chat account is theirs, and gets the
 * six-digit code for the bot. SPECS.md, section "Console", part 2. The router sends a
 * person without a session to sign-in first.
 */
export function LinkPage({ token }: { token: string }) {
  const challenge = useQuery({
    queryKey: ['link-challenge', token],
    queryFn: ({ signal }) => api.request<LinkChallenge>(linkChallengePath(token), { signal }),
    gcTime: 0,
  });
  // The mutation keeps no result in the cache. The code stays only while this page shows.
  const confirm = useMutation({
    mutationFn: () => api.request<LinkCode>(linkChallengePath(token, 'confirm'), { method: 'POST', body: {} }),
    gcTime: 0,
  });
  const { reset } = confirm;
  // The browser can keep the page in its back-forward cache. Back from a different site then removes the code.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent): void => {
      if (event.persisted) reset();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, [reset]);

  let body;
  if (challenge.isPending) body = <Loading />;
  else if (challenge.isError) body = isGone(challenge.error) ? <Gone /> : <ErrorMessage error={challenge.error} />;
  // The token can expire between the page load and the confirmation. The page then shows no confirm button.
  else if (confirm.isError && isGone(confirm.error)) body = <Gone />;
  else if (confirm.isSuccess) {
    body = (
      <Alert role="status">
        <AlertDescription className="grid gap-2">
          <p>{t('link.codeIntro')}</p>
          <p className="font-mono text-3xl tracking-widest" data-link-code>
            {confirm.data.code}
          </p>
          <p>{t('link.codeExpires', { time: formatTime(confirm.data.expiresAt) ?? '' })}</p>
        </AlertDescription>
      </Alert>
    );
  } else {
    const { provider, displayName } = challenge.data;
    body = (
      <div className="grid gap-4">
        <p className="break-all">
          {displayName === null ? t('link.introNoName', { provider }) : t('link.intro', { name: displayName, provider })}
        </p>
        <p>{t('link.warning')}</p>
        <div>
          <Button type="button" onClick={() => confirm.mutate()} disabled={confirm.isPending}>
            {confirm.isPending ? t('link.pending') : t('link.confirm')}
          </Button>
        </div>
        {confirm.isError && <ErrorMessage error={confirm.error} />}
      </div>
    );
  }

  return (
    <>
      <PageTitle>{t('link.title')}</PageTitle>
      {body}
    </>
  );
}
