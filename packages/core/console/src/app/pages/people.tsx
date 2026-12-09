import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';

// A type-only import adds no code to the bundle. Issue 266 moves the other API types of the console to the contracts too.
import type {
  AccountStatus,
  AdminAccount,
  AdminAccountPage,
  InvitedAccount,
  IssuedServiceCredential,
  LinkBlock,
  LinkBlockPage,
  LinkedIdentity,
  LinkedIdentityList,
  ReissuedInvitation,
  RoleList,
  ServiceCredential,
  ServiceCredentialList,
  SystemRole,
} from '../../../../src/contracts/views.js';
import { SYSTEM_ROLES } from '../api.js';
import {
  LIST_PAGE_SIZE,
  LIST_REFRESH_MS,
  accountPath,
  accountRolePath,
  accountsPath,
  adminLinkPath,
  api,
  credentialPath,
  linkBlockPagePath,
  linkBlocksPath,
} from '../client.js';
import { ErrorMessage, FactorsCell, Loading, PageTitle, SectionTitle } from '../components.js';
import type { BadgeVariant } from '../components.js';
import { formatTime } from '../format.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';
import { NativeSelect, NativeSelectOption } from '../ui/native-select.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const ACCOUNTS_KEY = ['admin-accounts'] as const;
const ROLES_KEY = ['admin-roles'] as const;
const CREDENTIALS_KEY = ['admin-credentials'] as const;
const LINKS_KEY = ['admin-links'] as const;
const BLOCKS_KEY = ['admin-link-blocks'] as const;

/** The kind of account that the page lists: person accounts or service accounts. */
type Kind = AdminAccount['kind'];

const STATUS_VARIANTS: Record<AccountStatus, BadgeVariant> = {
  invited: 'outline',
  active: 'secondary',
  suspended: 'destructive',
};

/** An invitation URL that the dialog shows once. The page keeps it only while the dialog is open. */
interface ShownInvitation {
  name: string;
  url: string;
}

/** A client credential that the dialog shows once. The page keeps it only while the dialog is open. */
interface ShownCredential {
  name: string;
  clientId: string;
  clientSecret: string;
}

/**
 * A read-only value with a copy button. Give `copyLabel` when the dialog has more than
 * one copy button, so that each button has its own name.
 */
function CopyField({
  id,
  label,
  value,
  failedText,
  copyLabel,
}: {
  id: string;
  label: string;
  value: string;
  failedText: string;
  copyLabel?: string;
}) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyValue = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  };
  return (
    <div className="grid gap-1">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex gap-2">
        <Input id={id} readOnly value={value} className="font-mono" onFocus={(event) => event.currentTarget.select()} />
        <Button type="button" variant="outline" aria-label={copyLabel} onClick={() => void copyValue()}>
          {copy === 'copied' ? t('people.copied') : t('people.copy')}
        </Button>
      </div>
      {copy === 'failed' && <p className="text-sm text-destructive">{failedText}</p>}
    </div>
  );
}

/**
 * The dialog that shows an invitation URL once, with a copy button and a warning.
 * When the dialog closes, the page removes the URL from its state.
 */
function InvitationDialog({ invitation, onClose }: { invitation: ShownInvitation; onClose: () => void }) {
  return (
    <Dialog aria-labelledby="invitation-title" aria-describedby="invitation-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="invitation-title">{t('people.inviteUrlTitle', { name: invitation.name })}</DialogTitle>
        <DialogDescription id="invitation-text">{t('people.inviteUrlText', { name: invitation.name })}</DialogDescription>
      </DialogHeader>
      <Alert variant="destructive">
        <AlertDescription>
          <p>{t('people.inviteUrlWarning')}</p>
        </AlertDescription>
      </Alert>
      <CopyField id="invitation-url" label={t('people.inviteUrl')} value={invitation.url} failedText={t('people.copyFailed')} />
      <DialogFooter>
        <Button type="button" onClick={onClose}>
          {t('people.close')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * The dialog that shows a new client ID and its secret once, with copy buttons and a
 * warning. When the dialog closes, the page removes the secret from its state.
 */
function CredentialDialog({ shown, onClose }: { shown: ShownCredential; onClose: () => void }) {
  return (
    <Dialog aria-labelledby="credential-title" aria-describedby="credential-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="credential-title" className="break-all">
          {t('people.credentialTitle', { name: shown.name })}
        </DialogTitle>
        <DialogDescription id="credential-text">{t('people.credentialText', { name: shown.name })}</DialogDescription>
      </DialogHeader>
      <Alert variant="destructive">
        <AlertDescription>
          <p>{t('people.credentialWarning')}</p>
        </AlertDescription>
      </Alert>
      <CopyField
        id="credential-client-id"
        label={t('people.clientId')}
        value={shown.clientId}
        failedText={t('people.copyValueFailed')}
        copyLabel={t('people.copyClientId')}
      />
      <CopyField
        id="credential-secret"
        label={t('people.clientSecret')}
        value={shown.clientSecret}
        failedText={t('people.copyValueFailed')}
        copyLabel={t('people.copySecret')}
      />
      <DialogFooter>
        <Button type="button" onClick={onClose}>
          {t('people.close')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** The confirmation of a revoke. It names the client ID and the service account. */
function RevokeCredentialDialog({
  account,
  credential,
  pending,
  onConfirm,
  onClose,
}: {
  account: AdminAccount;
  credential: ServiceCredential;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const values = { name: account.displayName, clientId: credential.clientId };
  return (
    <Dialog aria-labelledby="revoke-credential-title" aria-describedby="revoke-credential-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="revoke-credential-title" className="break-all">
          {t('people.revokeCredentialTitle', values)}
        </DialogTitle>
        <DialogDescription id="revoke-credential-text" className="break-all">
          {t('people.revokeCredentialText', values)}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('people.cancel')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {t('people.revokeCredentialConfirm')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * The active credentials of a service account, from
 * `GET /v1/admin/accounts/<id>/credentials`, and the button that issues a new one.
 * No item holds a secret.
 */
function ServiceCredentials({
  account,
  pending,
  onIssue,
  onRevoke,
}: {
  account: AdminAccount;
  pending: boolean;
  onIssue: () => void;
  onRevoke: (credential: ServiceCredential) => void;
}) {
  const credentials = useQuery({
    queryKey: [...CREDENTIALS_KEY, account.id],
    queryFn: async ({ signal }) => (await api.request<ServiceCredentialList>(accountPath(account.id, 'credentials'), { signal })).items,
    refetchInterval: LIST_REFRESH_MS,
  });
  let list: ReactNode;
  if (credentials.isPending) list = <Loading />;
  else if (credentials.isError) list = <ErrorMessage error={credentials.error} />;
  else if (credentials.data.length === 0) list = <span className="text-muted-foreground">{t('people.noCredentials')}</span>;
  else {
    list = (
      <ul className="grid gap-2">
        {credentials.data.map((credential) => (
          <li key={credential.id} data-credential-id={credential.id} className="grid gap-1">
            <span className="font-mono text-xs break-all">{credential.clientId}</span>
            <span className="text-xs text-muted-foreground">
              {t('people.credentialTimes', {
                created: formatTime(credential.createdAt) ?? '',
                used: formatTime(credential.lastUsedAt) ?? t('people.never'),
              })}
            </span>
            <div>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                aria-label={t('people.revokeCredentialLabel', { clientId: credential.clientId })}
                disabled={pending}
                onClick={() => onRevoke(credential)}
              >
                {t('people.revokeCredential')}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="grid gap-2">
      {list}
      <div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={t('people.issueCredentialLabel', { name: account.displayName })}
          disabled={pending}
          onClick={onIssue}
        >
          {t('people.issueCredential')}
        </Button>
      </div>
    </div>
  );
}

/** The chat account of a block: the provider, the tenant and the external ID. */
type ChatAccount = Pick<LinkedIdentity, 'provider' | 'tenant' | 'externalId'>;

/** The name of a chat account in the text of the page: the display name, or the platform user ID. */
function linkName(link: LinkedIdentity): string {
  return link.displayName ?? link.externalId;
}

/** The three values of a block, each with its name, for the text of the page. An empty tenant shows as none. */
function chatAccountText(chatAccount: ChatAccount): string {
  return t('people.chatAccount', {
    provider: chatAccount.provider,
    tenant: chatAccount.tenant === '' ? t('people.noTenant') : chatAccount.tenant,
    externalId: chatAccount.externalId,
  });
}

/** The confirmation of a link removal. It names the chat account and the account. */
function RemoveLinkDialog({
  account,
  link,
  pending,
  onConfirm,
  onClose,
}: {
  account: AdminAccount;
  link: LinkedIdentity;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const values = { link: linkName(link), name: account.displayName, chatAccount: chatAccountText(link) };
  return (
    <Dialog aria-labelledby="remove-admin-link-title" aria-describedby="remove-admin-link-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="remove-admin-link-title" className="break-all">
          {t('people.removeLinkTitle', values)}
        </DialogTitle>
        <DialogDescription id="remove-admin-link-text" className="break-all">
          {t('people.removeLinkText', values)}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('people.cancel')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {t('people.removeLinkConfirm')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** The name of a blocked chat account in the text of the page: the display name, or the platform user ID. */
function blockName(block: LinkBlock): string {
  return block.displayName ?? block.externalId;
}

/** The confirmation of the removal of a block. It names the chat account. */
function RemoveBlockDialog({
  block,
  pending,
  onConfirm,
  onClose,
}: {
  block: LinkBlock;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const values = { block: blockName(block), chatAccount: chatAccountText(block) };
  return (
    <Dialog aria-labelledby="remove-block-title" aria-describedby="remove-block-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="remove-block-title" className="break-all">
          {t('people.removeBlockTitle', values)}
        </DialogTitle>
        <DialogDescription id="remove-block-text" className="break-all">
          {t('people.removeBlockText', values)}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('people.cancel')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {t('people.removeBlockConfirm')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** An account that a block names: the display name and the email, or "Not known" for a block from before #510. */
function BlockAccount({ account }: { account: LinkBlock['account'] }) {
  if (account === null) return <span className="text-muted-foreground">{t('people.unknownAccount')}</span>;
  return (
    <>
      <div>{account.displayName}</div>
      {account.email !== null && <div className="text-xs text-muted-foreground">{account.email}</div>}
    </>
  );
}

/** The blocks of the link by email, from `GET /v1/admin/link-blocks`, the newest first, each with a button that removes it. */
function LinkBlocks({ pending, onRemove }: { pending: boolean; onRemove: (block: LinkBlock) => void }) {
  const blocks = useInfiniteQuery({
    queryKey: BLOCKS_KEY,
    queryFn: ({ pageParam, signal }) => api.request<LinkBlockPage>(linkBlockPagePath(LIST_PAGE_SIZE, pageParam), { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    refetchInterval: LIST_REFRESH_MS,
  });
  if (blocks.isPending) return <Loading />;
  if (blocks.isError) return <ErrorMessage error={blocks.error} />;
  const items = blocks.data.pages.flatMap((page) => page.items);
  return (
    <>
      {items.length === 0 ? (
        <p className="text-muted-foreground">{t('people.noBlocks')}</p>
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('people.column.chatAccount')}</TableHead>
              <TableHead scope="col">{t('people.column.blockedAccount')}</TableHead>
              <TableHead scope="col">{t('people.column.blockedBy')}</TableHead>
              <TableHead scope="col">{t('people.column.blockedAt')}</TableHead>
              <TableHead scope="col">{t('people.column.actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((block) => (
              <TableRow key={JSON.stringify([block.provider, block.tenant, block.externalId])} data-block-external-id={block.externalId}>
                <TableCell className="whitespace-normal">
                  <div className="font-medium break-all">{blockName(block)}</div>
                  <div className="font-mono text-xs break-all text-muted-foreground">{chatAccountText(block)}</div>
                </TableCell>
                <TableCell className="whitespace-normal">
                  <BlockAccount account={block.account} />
                </TableCell>
                <TableCell className="whitespace-normal">
                  <BlockAccount account={block.blockedBy} />
                </TableCell>
                <TableCell>{formatTime(block.createdAt)}</TableCell>
                <TableCell>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    aria-label={t('people.removeBlockLabel', { block: blockName(block) })}
                    disabled={pending}
                    onClick={() => onRemove(block)}
                  >
                    {t('people.removeBlock')}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {blocks.hasNextPage && (
        <Button type="button" variant="outline" onClick={() => void blocks.fetchNextPage()} disabled={blocks.isFetchingNextPage}>
          {t('people.more')}
        </Button>
      )}
    </>
  );
}

/** The chat accounts that are linked to a person, from `GET /v1/admin/accounts/<id>/links`, each with a Remove button. */
function AccountLinks({
  account,
  pending,
  onRemove,
}: {
  account: AdminAccount;
  pending: boolean;
  onRemove: (link: LinkedIdentity) => void;
}) {
  const links = useQuery({
    queryKey: [...LINKS_KEY, account.id],
    queryFn: async ({ signal }) => (await api.request<LinkedIdentityList>(accountPath(account.id, 'links'), { signal })).items,
    refetchInterval: LIST_REFRESH_MS,
  });
  if (links.isPending) return <Loading />;
  if (links.isError) return <ErrorMessage error={links.error} />;
  if (links.data.length === 0) return <span className="text-muted-foreground">{t('people.noLinks')}</span>;
  return (
    <ul className="grid gap-2">
      {links.data.map((link) => (
        <li key={link.id} data-link-id={link.id} className="grid gap-1">
          <span className="break-all">{linkName(link)}</span>
          <span className="font-mono text-xs break-all text-muted-foreground">{chatAccountText(link)}</span>
          <div>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              aria-label={t('people.removeLinkLabel', { link: linkName(link), name: account.displayName })}
              disabled={pending}
              onClick={() => onRemove(link)}
            >
              {t('people.removeLink')}
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}

/** The confirmation of a suspension. It names the account and asks for the reason. */
function SuspendDialog({
  account,
  pending,
  onConfirm,
  onClose,
}: {
  account: AdminAccount;
  pending: boolean;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (reason.trim() !== '') onConfirm(reason.trim());
  };
  return (
    <Dialog aria-labelledby="suspend-title" aria-describedby="suspend-text" onClose={onClose}>
      <form className="grid gap-4" onSubmit={submit}>
        <DialogHeader>
          <DialogTitle id="suspend-title">{t('people.suspendTitle', { name: account.displayName })}</DialogTitle>
          <DialogDescription id="suspend-text">
            {account.kind === 'service'
              ? t('people.suspendServiceText', { name: account.displayName, service: account.serviceName ?? '' })
              : t('people.suspendText', { name: account.displayName, email: account.email ?? '' })}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1">
          <Label htmlFor="suspend-reason">{t('people.suspendReason')}</Label>
          <Input id="suspend-reason" required maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t('people.cancel')}
          </Button>
          <Button type="submit" variant="destructive" disabled={pending || reason.trim() === ''}>
            {t('people.suspendConfirm', { name: account.displayName })}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** The roles of an account, each with a button that removes it. A role that the roles file lacks shows as unknown. */
function AccountRoles({ account, onRemove, pending }: { account: AdminAccount; onRemove: (role: string) => void; pending: boolean }) {
  if (account.appRoles.length === 0) return <span className="text-muted-foreground">{t('people.noRoles')}</span>;
  return (
    <ul className="flex flex-wrap gap-1">
      {account.appRoles.map((role) => {
        const unknown = account.unknownRoles.includes(role);
        return (
          <li key={role}>
            <Badge
              variant={unknown ? 'destructive' : 'outline'}
              data-role={role}
              title={unknown ? t('people.unknownRoleHelp') : undefined}
              className="gap-1 pr-1"
            >
              {role}
              {unknown && <span>({t('people.unknownRole')})</span>}
              <button
                type="button"
                className="rounded-full px-1 hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
                aria-label={t('people.removeRole', { role, name: account.displayName })}
                disabled={pending}
                onClick={() => onRemove(role)}
              >
                ×
              </button>
            </Badge>
          </li>
        );
      })}
    </ul>
  );
}

/** The selection of a role from the roles file, and the button that assigns it. */
function AssignRole({
  account,
  roles,
  pending,
  onAssign,
}: {
  account: AdminAccount;
  roles: readonly string[];
  pending: boolean;
  onAssign: (role: string) => void;
}) {
  const [role, setRole] = useState('');
  const choices = roles.filter((name) => !account.appRoles.includes(name));
  if (choices.length === 0) return null;
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (role === '') return;
    onAssign(role);
    setRole('');
  };
  return (
    <form className="flex items-center gap-2" onSubmit={submit}>
      <NativeSelect
        size="sm"
        aria-label={t('people.assignRole', { name: account.displayName })}
        value={role}
        onChange={(event) => setRole(event.target.value)}
      >
        <NativeSelectOption value="">{t('people.chooseRole')}</NativeSelectOption>
        {choices.map((name) => (
          <NativeSelectOption key={name} value={name}>
            {name}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <Button type="submit" size="sm" variant="outline" disabled={pending || role === ''}>
        {t('people.assign')}
      </Button>
    </form>
  );
}

/**
 * `/admin/people`: the accounts of the instance, with a filter for person accounts and
 * service accounts. For a person: the invitation, a new invitation, the chat accounts
 * with their removal, and the list of the blocks of the link by email. For a service
 * account: the creation and its client credentials. For each account: role assignment
 * and suspension. The navigation shows the page only to a caller with
 * `zelkova:accounts`. The API checks each permission, and a `403` names the missing
 * permission.
 */
export function PeoplePage() {
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<Kind>('person');
  const [invitation, setInvitation] = useState<ShownInvitation | null>(null);
  const [credential, setCredential] = useState<ShownCredential | null>(null);
  const [suspending, setSuspending] = useState<AdminAccount | null>(null);
  const [revoking, setRevoking] = useState<{ account: AdminAccount; credential: ServiceCredential } | null>(null);
  const [unlinking, setUnlinking] = useState<{ account: AdminAccount; link: LinkedIdentity } | null>(null);
  const [unblocking, setUnblocking] = useState<LinkBlock | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [serviceRoles, setServiceRoles] = useState<readonly string[]>([]);
  const [actionError, setActionError] = useState<unknown>(null);

  const accounts = useInfiniteQuery({
    queryKey: [...ACCOUNTS_KEY, kind],
    queryFn: ({ pageParam, signal }) => api.request<AdminAccountPage>(accountsPath(kind, LIST_PAGE_SIZE, pageParam), { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    refetchInterval: LIST_REFRESH_MS,
  });
  // GET /v1/admin/roles needs zelkova:roles too. The page reads it after the accounts, so a
  // member who opens the page sees one message, with zelkova:accounts.
  const roles = useQuery({
    queryKey: ROLES_KEY,
    queryFn: ({ signal }) => api.request<RoleList>('/v1/admin/roles', { signal }),
    enabled: accounts.isSuccess,
  });
  const roleNames = roles.data?.items.map((role) => role.name) ?? [];

  const changed = async (): Promise<void> => {
    setActionError(null);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ACCOUNTS_KEY }),
      queryClient.invalidateQueries({ queryKey: ROLES_KEY }),
      queryClient.invalidateQueries({ queryKey: CREDENTIALS_KEY }),
      queryClient.invalidateQueries({ queryKey: LINKS_KEY }),
      queryClient.invalidateQueries({ queryKey: BLOCKS_KEY }),
    ]);
  };

  // The mutations that return an invitation URL keep no result in the cache. The dialog holds the URL.
  const invite = useMutation({
    mutationFn: (body: { email: string; displayName: string; systemRole: SystemRole }) =>
      api.request<InvitedAccount>('/v1/admin/accounts', { method: 'POST', body }),
    gcTime: 0,
    onSuccess: (result) => {
      setInvitation({ name: result.account.displayName, url: result.inviteUrl });
      return changed();
    },
    onError: setActionError,
  });
  const reinvite = useMutation({
    mutationFn: (account: AdminAccount) =>
      api.request<ReissuedInvitation>(accountPath(account.id, 'invitation'), { method: 'POST', body: {} }),
    gcTime: 0,
    onSuccess: (result, account) => {
      setInvitation({ name: account.displayName, url: result.inviteUrl });
      return changed();
    },
    onError: setActionError,
  });
  const createService = useMutation({
    mutationFn: (body: { serviceName: string; displayName: string; appRoles: string[] }) =>
      api.request<AdminAccount>('/v1/admin/service-accounts', { method: 'POST', body }),
    onSuccess: changed,
    onError: setActionError,
  });
  // The mutation keeps no secret in the cache. The dialog holds it, and a close resets the mutation.
  const issue = useMutation({
    mutationFn: (account: AdminAccount) =>
      api.request<IssuedServiceCredential>(accountPath(account.id, 'credentials'), { method: 'POST', body: {} }),
    gcTime: 0,
    onSuccess: (result, account) => {
      setCredential({ name: account.displayName, clientId: result.clientId, clientSecret: result.clientSecret });
      return changed();
    },
    onError: setActionError,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.request<null>(credentialPath(id), { method: 'DELETE' }),
    onSuccess: () => {
      setRevoking(null);
      return changed();
    },
    onError: (error) => {
      setRevoking(null);
      setActionError(error);
    },
  });
  const removeLink = useMutation({
    mutationFn: (link: LinkedIdentity) => api.request<null>(adminLinkPath(link.id), { method: 'DELETE' }),
    onSuccess: (_result, link) => {
      setUnlinking(null);
      setNotice(t('people.linkRemoved', { link: linkName(link), chatAccount: chatAccountText(link) }));
      return changed();
    },
    onError: (error) => {
      setUnlinking(null);
      setNotice(null);
      setActionError(error);
    },
  });
  const unblock = useMutation({
    mutationFn: (block: LinkBlock) =>
      api.request<null>(linkBlocksPath({ provider: block.provider, tenant: block.tenant, externalId: block.externalId }), {
        method: 'DELETE',
      }),
    onSuccess: (_result, block) => {
      setUnblocking(null);
      setNotice(t('people.unblocked', { chatAccount: chatAccountText(block) }));
      return changed();
    },
    onError: (error) => {
      setUnblocking(null);
      setNotice(null);
      setActionError(error);
    },
  });
  const suspend = useMutation({
    mutationFn: ({ account, reason }: { account: AdminAccount; reason: string }) =>
      api.request<null>(accountPath(account.id, 'suspend'), { method: 'POST', body: { reason } }),
    onSuccess: () => {
      setSuspending(null);
      return changed();
    },
    onError: (error) => {
      setSuspending(null);
      setActionError(error);
    },
  });
  const reactivate = useMutation({
    mutationFn: (account: AdminAccount) => api.request<null>(accountPath(account.id, 'reactivate'), { method: 'POST', body: {} }),
    onSuccess: changed,
    onError: setActionError,
  });
  const role = useMutation({
    mutationFn: ({ account, name, assign }: { account: AdminAccount; name: string; assign: boolean }) =>
      api.request<null>(accountRolePath(account.id, name), { method: assign ? 'PUT' : 'DELETE' }),
    onSuccess: changed,
    onError: setActionError,
  });

  const closeInvitation = (): void => {
    setInvitation(null);
    invite.reset();
    reinvite.reset();
  };

  const closeCredential = (): void => {
    setCredential(null);
    issue.reset();
  };

  const submitInvite = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const text = (name: string): string => {
      const value = form.get(name);
      return typeof value === 'string' ? value.trim() : '';
    };
    invite.mutate(
      { email: text('email'), displayName: text('displayName'), systemRole: text('systemRole') as SystemRole },
      { onSuccess: () => formElement.reset() },
    );
  };

  const submitService = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const text = (name: string): string => {
      const value = form.get(name);
      return typeof value === 'string' ? value.trim() : '';
    };
    createService.mutate(
      { serviceName: text('serviceName'), displayName: text('displayName'), appRoles: [...serviceRoles] },
      {
        onSuccess: () => {
          formElement.reset();
          setServiceRoles([]);
        },
      },
    );
  };

  if (accounts.isPending) return <Loading />;
  if (accounts.isError) {
    return (
      <>
        <PageTitle>{t('people.title')}</PageTitle>
        <ErrorMessage error={accounts.error} />
      </>
    );
  }

  const items = accounts.data.pages.flatMap((page) => page.items);
  const busy =
    role.isPending ||
    suspend.isPending ||
    reactivate.isPending ||
    reinvite.isPending ||
    issue.isPending ||
    revoke.isPending ||
    removeLink.isPending ||
    unblock.isPending;
  const service = kind === 'service';

  return (
    <>
      <PageTitle>{t('people.title')}</PageTitle>
      {actionError !== null && <ErrorMessage error={actionError} />}
      {notice !== null && (
        <Alert role="status">
          <AlertDescription>
            <p className="break-all">{notice}</p>
          </AlertDescription>
        </Alert>
      )}

      <div className="grid max-w-xs gap-1">
        <Label htmlFor="people-kind">{t('people.kind')}</Label>
        <NativeSelect
          id="people-kind"
          value={kind}
          onChange={(event) => {
            setActionError(null);
            setNotice(null);
            setKind(event.target.value as Kind);
          }}
        >
          <NativeSelectOption value="person">{t('people.kind.person')}</NativeSelectOption>
          <NativeSelectOption value="service">{t('people.kind.service')}</NativeSelectOption>
        </NativeSelect>
      </div>

      {service ? (
        <section aria-labelledby="people-create-service">
          <SectionTitle id="people-create-service">{t('people.createService')}</SectionTitle>
          <form aria-labelledby="people-create-service" className="grid gap-3 sm:grid-cols-3" onSubmit={submitService}>
            <div className="grid gap-1">
              <Label htmlFor="service-name">{t('people.serviceName')}</Label>
              <Input
                id="service-name"
                name="serviceName"
                required
                maxLength={63}
                pattern="[a-z][a-z0-9_\-]*"
                title={t('people.serviceNameHelp')}
                autoComplete="off"
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="service-display-name">{t('people.displayName')}</Label>
              <Input id="service-display-name" name="displayName" required maxLength={256} autoComplete="off" />
            </div>
            <div className="flex items-end">
              <Button type="submit" disabled={createService.isPending}>
                {createService.isPending ? t('people.createServicePending') : t('people.createServiceSubmit')}
              </Button>
            </div>
            {roleNames.length > 0 && (
              <fieldset className="grid gap-2 sm:col-span-3">
                <legend className="mb-1 text-sm font-medium">{t('people.column.roles')}</legend>
                <div className="flex flex-wrap gap-4">
                  {roleNames.map((name) => (
                    <div key={name} className="flex items-center gap-2">
                      <Checkbox
                        id={`service-role-${name}`}
                        checked={serviceRoles.includes(name)}
                        onCheckedChange={(checked) =>
                          setServiceRoles((current) => (checked === true ? [...current, name] : current.filter((item) => item !== name)))
                        }
                      />
                      <Label htmlFor={`service-role-${name}`}>{name}</Label>
                    </div>
                  ))}
                </div>
              </fieldset>
            )}
          </form>
        </section>
      ) : (
      <section aria-labelledby="people-invite">
        <SectionTitle id="people-invite">{t('people.invite')}</SectionTitle>
        <form aria-labelledby="people-invite" className="grid gap-3 sm:grid-cols-4" onSubmit={submitInvite}>
          <div className="grid gap-1">
            <Label htmlFor="invite-email">{t('people.email')}</Label>
            <Input id="invite-email" name="email" type="email" required autoComplete="off" />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="invite-name">{t('people.displayName')}</Label>
            <Input id="invite-name" name="displayName" required autoComplete="off" />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="invite-system-role">{t('people.systemRole')}</Label>
            <NativeSelect id="invite-system-role" name="systemRole" defaultValue="member">
              {SYSTEM_ROLES.map((name) => (
                <NativeSelectOption key={name} value={name}>
                  {name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="flex items-end">
            <Button type="submit" disabled={invite.isPending}>
              {invite.isPending ? t('people.invitePending') : t('people.inviteSubmit')}
            </Button>
          </div>
        </form>
      </section>
      )}

      <section aria-labelledby="people-accounts">
        <SectionTitle id="people-accounts">{t('people.accounts')}</SectionTitle>
        {roles.isError && (
          <>
            <p className="text-sm text-muted-foreground">{t('people.rolesFailed')}</p>
            <ErrorMessage error={roles.error} />
          </>
        )}
        {items.length === 0 ? (
          <p className="text-muted-foreground">{service ? t('people.noServiceAccounts') : t('people.none')}</p>
        ) : (
          <Table className="mb-4">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('people.column.name')}</TableHead>
                <TableHead scope="col">{t('people.column.status')}</TableHead>
                {!service && <TableHead scope="col">{t('people.column.systemRole')}</TableHead>}
                {!service && <TableHead scope="col">{t('factors.column')}</TableHead>}
                <TableHead scope="col">{t('people.column.roles')}</TableHead>
                {service ? (
                  <TableHead scope="col">{t('people.column.credentials')}</TableHead>
                ) : (
                  <TableHead scope="col">{t('people.column.links')}</TableHead>
                )}
                <TableHead scope="col">{t('people.column.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((account) => (
                <TableRow key={account.id} data-account-id={account.id}>
                  <TableCell>
                    <div className="font-medium">{account.displayName}</div>
                    <div className="text-xs text-muted-foreground">{service ? account.serviceName : account.email}</div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={STATUS_VARIANTS[account.status]} data-account-status={account.status}>
                      {t(`people.accountStatus.${account.status}` as MessageKey)}
                    </Badge>
                  </TableCell>
                  {!service && <TableCell>{account.systemRole}</TableCell>}
                  {!service && <FactorsCell factors={account.factors} />}
                  <TableCell className="whitespace-normal">
                    <div className="grid gap-2">
                      <AccountRoles
                        account={account}
                        pending={busy}
                        onRemove={(name) => role.mutate({ account, name, assign: false })}
                      />
                      <AssignRole
                        account={account}
                        roles={roleNames}
                        pending={busy}
                        onAssign={(name) => role.mutate({ account, name, assign: true })}
                      />
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    {service ? (
                      <ServiceCredentials
                        account={account}
                        pending={busy}
                        onIssue={() => issue.mutate(account)}
                        onRevoke={(item) => setRevoking({ account, credential: item })}
                      />
                    ) : (
                      <AccountLinks account={account} pending={busy} onRemove={(item) => setUnlinking({ account, link: item })} />
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-2">
                      {!service && account.status !== 'suspended' && (
                        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => reinvite.mutate(account)}>
                          {t('people.reinvite')}
                        </Button>
                      )}
                      {account.status === 'suspended' ? (
                        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => reactivate.mutate(account)}>
                          {t('people.reactivate')}
                        </Button>
                      ) : (
                        <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => setSuspending(account)}>
                          {t('people.suspend')}
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {accounts.hasNextPage && (
          <Button type="button" variant="outline" onClick={() => void accounts.fetchNextPage()} disabled={accounts.isFetchingNextPage}>
            {t('people.more')}
          </Button>
        )}
      </section>

      {!service && (
        <section aria-labelledby="people-blocks">
          <SectionTitle id="people-blocks">{t('people.blocks')}</SectionTitle>
          <p className="mb-3 text-sm text-muted-foreground">{t('people.blocksIntro')}</p>
          <LinkBlocks pending={busy} onRemove={setUnblocking} />
        </section>
      )}

      {invitation !== null && <InvitationDialog invitation={invitation} onClose={closeInvitation} />}
      {credential !== null && <CredentialDialog shown={credential} onClose={closeCredential} />}
      {revoking !== null && (
        <RevokeCredentialDialog
          account={revoking.account}
          credential={revoking.credential}
          pending={revoke.isPending}
          onConfirm={() => revoke.mutate(revoking.credential.id)}
          onClose={() => setRevoking(null)}
        />
      )}
      {unlinking !== null && (
        <RemoveLinkDialog
          account={unlinking.account}
          link={unlinking.link}
          pending={removeLink.isPending}
          onConfirm={() => removeLink.mutate(unlinking.link)}
          onClose={() => setUnlinking(null)}
        />
      )}
      {unblocking !== null && (
        <RemoveBlockDialog
          block={unblocking}
          pending={unblock.isPending}
          onConfirm={() => unblock.mutate(unblocking)}
          onClose={() => setUnblocking(null)}
        />
      )}
      {suspending !== null && (
        <SuspendDialog
          account={suspending}
          pending={suspend.isPending}
          onConfirm={(reason) => suspend.mutate({ account: suspending, reason })}
          onClose={() => setSuspending(null)}
        />
      )}
    </>
  );
}
