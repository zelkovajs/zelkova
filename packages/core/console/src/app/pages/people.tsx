import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { FormEvent } from 'react';

// A type-only import adds no code to the bundle. Issue 266 moves the other API types of the console to the contracts too.
import type {
  AccountStatus,
  AdminAccount,
  AdminAccountPage,
  InvitedAccount,
  ReissuedInvitation,
  RoleList,
  SystemRole,
} from '../../../../src/contracts/views.js';
import { LIST_REFRESH_MS, accountPath, accountRolePath, accountsPath, api } from '../client.js';
import { ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Badge } from '../ui/badge.js';
import type { badgeVariants } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';
import { NativeSelect, NativeSelectOption } from '../ui/native-select.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const PAGE_SIZE = 50;
const SYSTEM_ROLES: readonly SystemRole[] = ['member', 'admin', 'owner'];
const ACCOUNTS_KEY = ['admin-accounts'] as const;
const ROLES_KEY = ['admin-roles'] as const;

type BadgeVariant = NonNullable<Parameters<typeof badgeVariants>[0]>['variant'];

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

/**
 * The dialog that shows an invitation URL once, with a copy button and a warning.
 * When the dialog closes, the page removes the URL from its state.
 */
function InvitationDialog({ invitation, onClose }: { invitation: ShownInvitation; onClose: () => void }) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyUrl = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(invitation.url);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  };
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
      <div className="grid gap-1">
        <Label htmlFor="invitation-url">{t('people.inviteUrl')}</Label>
        <div className="flex gap-2">
          <Input id="invitation-url" readOnly value={invitation.url} className="font-mono" onFocus={(event) => event.currentTarget.select()} />
          <Button type="button" variant="outline" onClick={() => void copyUrl()}>
            {copy === 'copied' ? t('people.copied') : t('people.copy')}
          </Button>
        </div>
        {copy === 'failed' && <p className="text-sm text-destructive">{t('people.copyFailed')}</p>}
      </div>
      <DialogFooter>
        <Button type="button" onClick={onClose}>
          {t('people.close')}
        </Button>
      </DialogFooter>
    </Dialog>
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
            {t('people.suspendText', { name: account.displayName, email: account.email ?? '' })}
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
 * `/admin/people`: the people of the instance, the invitation of a new person, a new
 * invitation for an account, role assignment, and suspension. The navigation shows the
 * page only to a caller with `zelkova:accounts`. The API checks each permission, and a
 * `403` names the missing permission.
 */
export function PeoplePage() {
  const queryClient = useQueryClient();
  const [invitation, setInvitation] = useState<ShownInvitation | null>(null);
  const [suspending, setSuspending] = useState<AdminAccount | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);

  const accounts = useInfiniteQuery({
    queryKey: ACCOUNTS_KEY,
    queryFn: ({ pageParam, signal }) => api.request<AdminAccountPage>(accountsPath(PAGE_SIZE, pageParam), { signal }),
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
  const busy = role.isPending || suspend.isPending || reactivate.isPending || reinvite.isPending;

  return (
    <>
      <PageTitle>{t('people.title')}</PageTitle>
      {actionError !== null && <ErrorMessage error={actionError} />}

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

      <section aria-labelledby="people-accounts">
        <SectionTitle id="people-accounts">{t('people.accounts')}</SectionTitle>
        {roles.isError && (
          <>
            <p className="text-sm text-muted-foreground">{t('people.rolesFailed')}</p>
            <ErrorMessage error={roles.error} />
          </>
        )}
        {items.length === 0 ? (
          <p className="text-muted-foreground">{t('people.none')}</p>
        ) : (
          <Table className="mb-4">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('people.column.name')}</TableHead>
                <TableHead scope="col">{t('people.column.status')}</TableHead>
                <TableHead scope="col">{t('people.column.systemRole')}</TableHead>
                <TableHead scope="col">{t('people.column.roles')}</TableHead>
                <TableHead scope="col">{t('people.column.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((account) => (
                <TableRow key={account.id} data-account-id={account.id}>
                  <TableCell>
                    <div className="font-medium">{account.displayName}</div>
                    <div className="text-xs text-muted-foreground">{account.email}</div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={STATUS_VARIANTS[account.status]} data-account-status={account.status}>
                      {t(`people.accountStatus.${account.status}` as MessageKey)}
                    </Badge>
                  </TableCell>
                  <TableCell>{account.systemRole}</TableCell>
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
                  <TableCell>
                    <div className="flex flex-wrap gap-2">
                      {account.status !== 'suspended' && (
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

      {invitation !== null && <InvitationDialog invitation={invitation} onClose={closeInvitation} />}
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
