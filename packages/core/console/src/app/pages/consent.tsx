import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode } from 'react';

import { ApiError } from '../api.js';
import { api, meQuery } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading } from '../components.js';
import { APP_TITLE, t } from '../messages.js';
import {
  INVALID_SIGNATURE,
  NoRedirectError,
  authorizationOf,
  grantableGroups,
  isSafeRedirect,
  redirectHost,
  redirectUrlOf,
  signedQuery,
} from '../oauth.js';
import type { Authorization, PermissionGroup } from '../oauth.js';
import { Button } from '../ui/button.js';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card.js';
import { Checkbox } from '../ui/checkbox.js';
import { Label } from '../ui/label.js';

/** The public fields of a client from `GET /auth/oauth2/public-client`. Each one is text from the client. */
interface PublicClient {
  client_id?: string;
  client_name?: string;
}

/**
 * `/consent`: a signed-in person approves an MCP client and chooses its permissions.
 * SPECS.md, section "Console", part 2, states the query and the calls of the page.
 * The name and the URLs of a client are text from the client. React shows them as
 * text, and the page loads no logo and shows no link of the client.
 */
export function ConsentPage() {
  const [query] = useState(() => signedQuery('/consent'));
  const authorization = query === undefined ? undefined : authorizationOf(query);
  if (query === undefined || authorization === undefined) {
    return (
      <ConsentFrame>
        <ErrorAlert>
          <p>{t('consent.noRequest')}</p>
        </ErrorAlert>
      </ConsentFrame>
    );
  }
  return <ConsentForm query={query} authorization={authorization} />;
}

function ConsentForm({ query, authorization }: { query: string; authorization: Authorization }) {
  const me = useQuery(meQuery);
  const client = useQuery({
    queryKey: ['oauth-client', authorization.clientId],
    queryFn: ({ signal }) =>
      api.request<PublicClient>(`/auth/oauth2/public-client?${new URLSearchParams({ client_id: authorization.clientId })}`, {
        signal,
      }),
    retry: false,
  });
  const groups = me.data === undefined ? [] : grantableGroups(me.data.access.permissions);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const decide = async (accept: boolean): Promise<void> => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const ticked = groups.flatMap((group) => group.permissions).filter((p) => !unticked.has(p));
      const body = accept
        ? { accept: true, oauth_query: query, zelkova_permissions: ticked }
        : { accept: false, oauth_query: query };
      const response = await api.request<unknown>('/auth/oauth2/consent', { method: 'POST', body });
      const url = redirectUrlOf(response);
      if (url === undefined || !isSafeRedirect(url, window.location.href)) throw new NoRedirectError('The consent gave no URL to open.');
      // The client waits at its redirect URI. A full page load leaves the console.
      window.location.assign(url);
    } catch (caught) {
      setError(caught);
      setPending(false);
    }
  };

  if (me.isPending || client.isPending) return <Loading />;
  if (me.isError) return <ConsentFrame><ErrorMessage error={me.error} /></ConsentFrame>;
  if (client.isError) {
    const unknown = client.error instanceof ApiError && client.error.status === 404;
    return (
      <ConsentFrame>
        {unknown ? (
          <ErrorAlert>
            <p>{t('consent.unknownClient')}</p>
          </ErrorAlert>
        ) : (
          <ErrorMessage error={client.error} />
        )}
      </ConsentFrame>
    );
  }

  const name = client.data.client_name !== undefined && client.data.client_name !== '' ? client.data.client_name : authorization.clientId;
  const toggle = (permission: string, checked: boolean): void => {
    setUnticked((current) => {
      const next = new Set(current);
      if (checked) next.delete(permission);
      else next.add(permission);
      return next;
    });
  };

  return (
    <ConsentFrame description={<p>{t('consent.intro', { name, app: APP_TITLE })}</p>}>
      <dl className="mb-4 grid gap-2 text-sm">
        <div>
          <dt className="font-medium">{t('consent.client')}</dt>
          <dd className="break-all">{name}</dd>
        </div>
        <div>
          <dt className="font-medium">{t('consent.metadataUrl')}</dt>
          <dd className="font-mono break-all">{authorization.clientId}</dd>
        </div>
        <div>
          <dt className="font-medium">{t('consent.resources')}</dt>
          {authorization.resources.map((resource) => (
            <dd key={resource} className="font-mono break-all">
              {resource}
            </dd>
          ))}
        </div>
        <div>
          <dt className="font-medium">{t('consent.redirect')}</dt>
          <dd className="font-mono break-all">{redirectHost(authorization.redirectUri)}</dd>
        </div>
      </dl>
      <Checklist groups={groups} unticked={unticked} disabled={pending} onToggle={toggle} />
      <div className="mt-4 flex gap-2">
        <Button type="button" disabled={pending} onClick={() => void decide(true)}>
          {t('consent.allow')}
        </Button>
        <Button type="button" variant="outline" disabled={pending} onClick={() => void decide(false)}>
          {t('consent.deny')}
        </Button>
      </div>
      {error !== null && <ConsentError error={error} />}
    </ConsentFrame>
  );
}

/** The permissions of the person, grouped by namespace, with a checkbox for each one. */
function Checklist({
  groups,
  unticked,
  disabled,
  onToggle,
}: {
  groups: readonly PermissionGroup[];
  unticked: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (permission: string, checked: boolean) => void;
}) {
  if (groups.length === 0) return <p className="text-sm text-muted-foreground">{t('consent.noPermissions')}</p>;
  return (
    <fieldset className="grid gap-3">
      <legend className="mb-2 text-sm font-medium">{t('consent.permissions')}</legend>
      {groups.map((group) => (
        <section key={group.namespace} aria-label={group.namespace} className="grid gap-2">
          <h2 className="text-sm font-semibold">{group.namespace}</h2>
          {group.permissions.map((permission) => {
            const id = `consent-${permission}`;
            return (
              <div key={permission} className="flex items-center gap-2">
                <Checkbox
                  id={id}
                  checked={!unticked.has(permission)}
                  disabled={disabled}
                  onCheckedChange={(checked) => onToggle(permission, checked === true)}
                />
                <Label htmlFor={id} className="font-mono">
                  {permission}
                </Label>
              </div>
            );
          })}
        </section>
      ))}
    </fieldset>
  );
}

/** A changed or expired query has its own message. Each other error has the shared message. */
function ConsentError({ error }: { error: unknown }) {
  if (error instanceof ApiError && error.code === INVALID_SIGNATURE) {
    return (
      <ErrorAlert>
        <p>{t('consent.expired')}</p>
      </ErrorAlert>
    );
  }
  if (error instanceof NoRedirectError) {
    return (
      <ErrorAlert>
        <p>{t('consent.badResponse')}</p>
      </ErrorAlert>
    );
  }
  return <ErrorMessage error={error} />;
}

function ConsentFrame({ description, children }: { description?: ReactNode; children: ReactNode }) {
  return (
    <main className="mx-auto max-w-md p-4 pt-16">
      <Card>
        <CardHeader>
          <CardTitle>
            <h1 className="text-xl">{t('consent.title')}</h1>
          </CardTitle>
          {description !== undefined && <CardDescription>{description}</CardDescription>}
        </CardHeader>
        <CardContent>{children}</CardContent>
      </Card>
    </main>
  );
}
