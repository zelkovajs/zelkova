import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';

import { ApiError } from '../api.js';
import type { LinkedIdentity } from '../api.js';
import { LINK_CALLBACK_API_PATH, api, linksQuery } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle } from '../components.js';
import { t } from '../messages.js';

/**
 * `/account/link-callback`: the sign-in of a chat service returns here with `state`
 * and `code`. The page sends both to `POST /v1/me/links/callback` once. After the link,
 * it opens My account, which shows the new link. SPECS.md, section Identity, part 4,
 * "Linking a channel account", flow 1.
 */
export function LinkCallbackPage({ state, code }: { state?: string; code?: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const complete = useMutation({
    mutationFn: (body: { state: string; code: string }) =>
      api.request<LinkedIdentity>(LINK_CALLBACK_API_PATH, { method: 'POST', body }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: linksQuery.queryKey });
      await navigate({ to: '/account', replace: true });
    },
  });
  const { mutate } = complete;
  // Identity uses a state once, so the page sends it once.
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current || state === undefined || code === undefined) return;
    sent.current = true;
    mutate({ state, code });
  }, [mutate, state, code]);

  let body;
  // A person who cancels the sign-in comes back without a code.
  if (state === undefined || code === undefined) {
    body = (
      <ErrorAlert>
        <p>{t('linkCallback.cancelled')}</p>
      </ErrorAlert>
    );
  } else if (complete.isError) {
    body =
      complete.error instanceof ApiError && complete.error.status === 404 ? (
        <ErrorAlert>
          <p>{t('linkCallback.gone')}</p>
        </ErrorAlert>
      ) : (
        <ErrorMessage error={complete.error} />
      );
  } else {
    body = <Loading />;
  }
  return (
    <>
      <PageTitle>{t('linkCallback.title')}</PageTitle>
      {body}
      <p>
        <Link to="/account" className="underline">
          {t('linkCallback.back')}
        </Link>
      </p>
    </>
  );
}
