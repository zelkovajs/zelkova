import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import type { ClientGrant, LinkStart, LinkedIdentity } from '../api.js';
import { api, grantsPath, grantsQuery, linksPath, linksQuery, meQuery } from '../client.js';
import { ErrorMessage, Loading } from '../components.js';
import { formatTime } from '../format.js';
import { APP_TITLE, t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

// The sections of the part "Connected as you" of the Connections page. The API gives each
// person only their own grants and links.

/** The permissions of a grant: "all", or the list that the person ticked on the consent page. */
function GrantScope({ grant }: { grant: ClientGrant }) {
  if (grant.scope === 'all') return <span data-grant-scope="all">{t('account.scopeAll')}</span>;
  if (grant.scope.length === 0) return <span className="text-muted-foreground">{t('account.scopeNone')}</span>;
  return (
    <ul className="flex flex-wrap gap-1">
      {grant.scope.map((permission) => (
        <li key={permission}>
          <Badge variant="outline" className="font-mono">
            {permission}
          </Badge>
        </li>
      ))}
    </ul>
  );
}

/**
 * The confirmation of a revoke. It names the client and its metadata URL. Both are
 * text from the client, and React shows them as text.
 */
function RevokeDialog({
  grant,
  pending,
  onConfirm,
  onClose,
}: {
  grant: ClientGrant;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog aria-labelledby="revoke-title" aria-describedby="revoke-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="revoke-title" className="break-all">
          {t('account.revokeTitle', { name: grant.clientName })}
        </DialogTitle>
        <DialogDescription id="revoke-text" className="break-all">
          {t('account.revokeText', { name: grant.clientName, url: grant.clientId, app: APP_TITLE })}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('account.revokeKeep')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {pending ? t('account.revokePending') : t('account.revokeConfirm')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * The client grants of the person that are not revoked, each with a Revoke button.
 * The name and the metadata URL of a client are text from the client. The list shows
 * them as text, and it loads no logo and shows no link of the client.
 */
export function Grants() {
  const queryClient = useQueryClient();
  const grants = useQuery(grantsQuery);
  const [revoking, setRevoking] = useState<ClientGrant | null>(null);
  const [revoked, setRevoked] = useState<string | null>(null);
  const revoke = useMutation({
    mutationFn: (grant: ClientGrant) => api.request<null>(grantsPath(grant.id), { method: 'DELETE' }),
    onSuccess: (_result, grant) => {
      setRevoking(null);
      setRevoked(grant.clientName);
    },
    onError: () => setRevoking(null),
    // After a success or an error, the list reads the grants again. A different tab possibly revoked the grant first.
    onSettled: () => queryClient.invalidateQueries({ queryKey: grantsQuery.queryKey }),
  });

  if (grants.isPending) return <Loading />;
  if (grants.isError) return <ErrorMessage error={grants.error} />;
  const active = grants.data.filter((grant) => grant.revokedAt === null);

  return (
    <>
      {revoked !== null && (
        <Alert className="mb-4" role="status">
          <AlertDescription>
            <p className="break-all">{t('account.revoked', { name: revoked })}</p>
          </AlertDescription>
        </Alert>
      )}
      {revoke.isError && <ErrorMessage error={revoke.error} />}
      {active.length === 0 ? (
        <p className="text-muted-foreground">{t('account.noGrants')}</p>
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('account.column.client')}</TableHead>
              <TableHead scope="col">{t('account.column.scope')}</TableHead>
              <TableHead scope="col">{t('account.column.created')}</TableHead>
              <TableHead scope="col">{t('account.column.lastUsed')}</TableHead>
              <TableHead scope="col">{t('account.column.actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {active.map((grant) => (
              <TableRow key={grant.id} data-grant-id={grant.id}>
                <TableCell className="max-w-72 whitespace-normal">
                  <div className="font-medium break-all">{grant.clientName}</div>
                  <div className="font-mono text-xs break-all text-muted-foreground">{grant.clientId}</div>
                </TableCell>
                <TableCell className="whitespace-normal">
                  <GrantScope grant={grant} />
                </TableCell>
                <TableCell>{formatTime(grant.createdAt)}</TableCell>
                <TableCell>{formatTime(grant.lastUsedAt) ?? t('account.neverUsed')}</TableCell>
                <TableCell>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    aria-label={t('account.revokeLabel', { name: grant.clientName })}
                    disabled={revoke.isPending}
                    onClick={() => {
                      setRevoked(null);
                      revoke.reset();
                      setRevoking(grant);
                    }}
                  >
                    {t('account.revoke')}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {revoking !== null && (
        <RevokeDialog
          grant={revoking}
          pending={revoke.isPending}
          onConfirm={() => revoke.mutate(revoking)}
          onClose={() => setRevoking(null)}
        />
      )}
    </>
  );
}

/** The message of the name of each chat service of `identity.linkProviders`. */
const PROVIDER_NAMES: Readonly<Record<string, MessageKey>> = {
  slack: 'account.provider.slack',
  discord: 'account.provider.discord',
  oidc: 'account.provider.oidc',
};

/** The name of a chat service on a button, such as `Slack`. An unknown service keeps its own name. */
function providerName(provider: string): string {
  const key = Object.hasOwn(PROVIDER_NAMES, provider) ? PROVIDER_NAMES[provider] : undefined;
  return key === undefined ? provider : t(key);
}

/** The name of a chat account in the text of the page: the display name, or the platform user ID. */
function linkName(link: LinkedIdentity): string {
  return link.displayName ?? link.externalId;
}

/**
 * The confirmation of a link removal. It names the chat account. The removal blocks
 * the automatic link by email, so the dialog states that for a link by verified email.
 */
function RemoveLinkDialog({
  link,
  pending,
  onConfirm,
  onClose,
}: {
  link: LinkedIdentity;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const name = linkName(link);
  return (
    <Dialog aria-labelledby="remove-link-title" aria-describedby="remove-link-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="remove-link-title" className="break-all">
          {t('account.removeLinkTitle', { name })}
        </DialogTitle>
        <DialogDescription id="remove-link-text" className="break-all">
          {t('account.removeLinkText', { name, provider: link.provider, externalId: link.externalId })}
        </DialogDescription>
      </DialogHeader>
      {link.verifiedVia === 'email-policy' && (
        <Alert>
          <AlertDescription>
            <p>{t('account.removeLinkEmail')}</p>
          </AlertDescription>
        </Alert>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('account.removeLinkKeep')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {pending ? t('account.removeLinkPending') : t('account.removeLinkConfirm')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * The chat accounts that are linked to the person, each with a Remove button. The
 * display name comes from the chat platform, and React shows it as text.
 */
export function Links() {
  const queryClient = useQueryClient();
  const links = useQuery(linksQuery);
  const providers = useQuery(meQuery).data?.console.linkProviders ?? [];
  // The sign-in page of the chat service replaces the console. It returns to `/account/link-callback`.
  const connect = useMutation({
    mutationFn: (provider: string) => api.request<LinkStart>(linksPath(), { method: 'POST', body: { provider } }),
    onSuccess: (start) => window.location.assign(start.url),
  });
  const [removing, setRemoving] = useState<LinkedIdentity | null>(null);
  const [removed, setRemoved] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (link: LinkedIdentity) => api.request<null>(linksPath(link.id), { method: 'DELETE' }),
    onSuccess: (_result, link) => {
      setRemoving(null);
      setRemoved(linkName(link));
    },
    onError: () => setRemoving(null),
    onSettled: () => queryClient.invalidateQueries({ queryKey: linksQuery.queryKey }),
  });

  if (links.isPending) return <Loading />;
  if (links.isError) return <ErrorMessage error={links.error} />;

  return (
    <>
      {removed !== null && (
        <Alert className="mb-4" role="status">
          <AlertDescription>
            <p className="break-all">{t('account.linkRemoved', { name: removed })}</p>
          </AlertDescription>
        </Alert>
      )}
      {remove.isError && <ErrorMessage error={remove.error} />}
      {links.data.length === 0 ? (
        <p className="text-muted-foreground">{t('account.noLinks')}</p>
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('account.column.chatAccount')}</TableHead>
              <TableHead scope="col">{t('account.column.provider')}</TableHead>
              <TableHead scope="col">{t('account.column.verifiedVia')}</TableHead>
              <TableHead scope="col">{t('account.column.linked')}</TableHead>
              <TableHead scope="col">{t('account.column.actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {links.data.map((link) => (
              <TableRow key={link.id} data-link-id={link.id}>
                <TableCell className="max-w-72 whitespace-normal">
                  <div className="font-medium break-all">
                    {link.displayName ?? <span className="text-muted-foreground">{t('account.noDisplayName')}</span>}
                  </div>
                  <div className="font-mono text-xs break-all text-muted-foreground">{link.externalId}</div>
                </TableCell>
                <TableCell className="break-all whitespace-normal">{link.provider}</TableCell>
                <TableCell data-verified-via={link.verifiedVia}>
                  {t(`account.verifiedVia.${link.verifiedVia}` as MessageKey)}
                </TableCell>
                <TableCell>{formatTime(link.verifiedAt)}</TableCell>
                <TableCell>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    aria-label={t('account.removeLinkLabel', { name: linkName(link) })}
                    disabled={remove.isPending}
                    onClick={() => {
                      setRemoved(null);
                      remove.reset();
                      setRemoving(link);
                    }}
                  >
                    {t('account.removeLink')}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {connect.isError && <ErrorMessage error={connect.error} />}
      {providers.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {providers.map((provider) => (
            <Button
              key={provider}
              type="button"
              variant="outline"
              disabled={connect.isPending}
              onClick={() => connect.mutate(provider)}
            >
              {t('account.connect', { name: providerName(provider) })}
            </Button>
          ))}
        </div>
      )}
      {removing !== null && (
        <RemoveLinkDialog
          link={removing}
          pending={remove.isPending}
          onConfirm={() => remove.mutate(removing)}
          onClose={() => setRemoving(null)}
        />
      )}
    </>
  );
}
