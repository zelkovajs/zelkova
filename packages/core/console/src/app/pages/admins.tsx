import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { FormEvent } from 'react';

import type { AccountFactors, AccountStatus, AdminAccount, AdminAccountPage, SystemRole } from '../../../../src/contracts/views.js';
import { ADMINS_PERMISSION, SYSTEM_ROLES } from '../api.js';
import { LIST_PAGE_SIZE, LIST_REFRESH_MS, accountPath, accountsPath, api, meQuery } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle } from '../components.js';
import type { BadgeVariant } from '../components.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { NativeSelect, NativeSelectOption } from '../ui/native-select.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

// The People page reads the person accounts with the same key. So a change on one page also refreshes the other.
const ACCOUNTS_KEY = ['admin-accounts', 'person'] as const;

const STATUS_VARIANTS: Record<AccountStatus, BadgeVariant> = {
  invited: 'outline',
  active: 'secondary',
  suspended: 'destructive',
};

/**
 * The second factors of a person: "Passkey (2)", "Authenticator app", both, or "None".
 * When the factor rule applies to a person with none, a badge states that the person
 * must enroll at the next sign-in.
 */
function FactorsCell({ factors }: { factors: AccountFactors | null }) {
  if (factors === null) return <TableCell />;
  const names = [
    ...(factors.passkeys > 0 ? [t('admins.factors.passkeys', { count: factors.passkeys })] : []),
    ...(factors.totp ? [t('admins.factors.totp')] : []),
  ];
  return (
    <TableCell data-factors={names.length === 0 ? (factors.required ? 'missing' : 'none') : 'present'}>
      {names.length > 0 ? (
        names.join(', ')
      ) : factors.required ? (
        <Badge variant="destructive">
          {t('admins.factors.none')}: {t('admins.factors.required')}
        </Badge>
      ) : (
        t('admins.factors.none')
      )}
    </TableCell>
  );
}

/** A change of a system role that waits for the confirmation. */
interface Change {
  account: AdminAccount;
  role: SystemRole;
}

/** The confirmation of a change. It names the person, the roles before and after, and the end of the sessions. */
function ChangeDialog({ change, pending, onConfirm, onClose }: { change: Change; pending: boolean; onConfirm: () => void; onClose: () => void }) {
  const { account, role } = change;
  const values = { name: account.displayName, email: account.email ?? '', before: account.systemRole, after: role };
  return (
    <Dialog aria-labelledby="admins-change-title" aria-describedby="admins-change-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="admins-change-title" className="break-all">
          {t('admins.confirmTitle', values)}
        </DialogTitle>
        <DialogDescription id="admins-change-text" className="break-all">
          {t('admins.confirmText', values)} {t(role === 'member' ? 'admins.confirmMember' : 'admins.confirmElevated', values)}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('admins.cancel')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {t('admins.confirm', values)}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** The selection of a new system role for one account, and the button that asks for the confirmation. */
function RoleControl({ account, pending, onChange }: { account: AdminAccount; pending: boolean; onChange: (role: SystemRole) => void }) {
  const [role, setRole] = useState<SystemRole>(account.systemRole);
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (role !== account.systemRole) onChange(role);
  };
  return (
    <form className="flex items-center gap-2" onSubmit={submit}>
      <NativeSelect
        size="sm"
        aria-label={t('admins.roleFor', { name: account.displayName })}
        value={role}
        onChange={(event) => setRole(event.target.value as SystemRole)}
      >
        {SYSTEM_ROLES.map((name) => (
          <NativeSelectOption key={name} value={name}>
            {name}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={pending || role === account.systemRole}
        aria-label={t('admins.changeLabel', { name: account.displayName })}
      >
        {t('admins.change')}
      </Button>
    </form>
  );
}

/**
 * `/owner/admins`: each person account with its system role, and a control that changes
 * the role after a confirmation, with `PUT /v1/admin/accounts/<id>/system-role`. Only an
 * owner holds `zelkova:admins`, so the navigation shows the page only to an owner. The
 * API checks the permission. The page also shows the message with `zelkova:admins` and
 * reads no account when `GET /v1/me` lacks the permission.
 */
export function AdminsPage() {
  const permissions = useQuery(meQuery).data?.access.permissions ?? [];
  if (!permissions.includes(ADMINS_PERMISSION)) {
    return (
      <>
        <PageTitle>{t('admins.title')}</PageTitle>
        <ErrorAlert>
          <p>{t('error.forbidden', { missing: ADMINS_PERMISSION })}</p>
        </ErrorAlert>
      </>
    );
  }
  return <AdminsList />;
}

function AdminsList() {
  const queryClient = useQueryClient();
  const [changing, setChanging] = useState<Change | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const accounts = useInfiniteQuery({
    queryKey: ACCOUNTS_KEY,
    queryFn: ({ pageParam, signal }) => api.request<AdminAccountPage>(accountsPath('person', LIST_PAGE_SIZE, pageParam), { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    refetchInterval: LIST_REFRESH_MS,
  });
  const change = useMutation({
    mutationFn: ({ account, role }: Change) => api.request<null>(accountPath(account.id, 'system-role'), { method: 'PUT', body: { role } }),
    onMutate: () => setNotice(null),
    onSuccess: (_result, { account, role }) => setNotice(t('admins.changed', { name: account.displayName, role })),
    onSettled: () => {
      setChanging(null);
      // A change of the own role also changes the permissions in `GET /v1/me`, and so the navigation.
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-accounts'] }),
        queryClient.invalidateQueries({ queryKey: meQuery.queryKey }),
      ]);
    },
  });

  if (accounts.isPending) return <Loading />;
  // A failed refresh keeps the last list, and shows the error above it.
  if (accounts.data === undefined) {
    return (
      <>
        <PageTitle>{t('admins.title')}</PageTitle>
        <ErrorMessage error={accounts.error} />
      </>
    );
  }
  const items = accounts.data.pages.flatMap((page) => page.items);

  return (
    <>
      <PageTitle>{t('admins.title')}</PageTitle>
      {accounts.isError && <ErrorMessage error={accounts.error} />}
      {change.isError && <ErrorMessage error={change.error} />}
      {notice !== null && (
        <Alert role="status">
          <AlertDescription>
            <p className="break-all">{notice}</p>
          </AlertDescription>
        </Alert>
      )}
      <div className="mb-3 grid gap-2 text-sm text-muted-foreground">
        <p>{t('admins.help')}</p>
        <p data-admins-rule="last-owner">{t('admins.lastOwner')}</p>
        <p data-admins-rule="sessions">{t('admins.sessions')}</p>
      </div>
      {items.length === 0 ? (
        <p className="text-muted-foreground">{t('admins.none')}</p>
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('admins.column.name')}</TableHead>
              <TableHead scope="col">{t('admins.column.status')}</TableHead>
              <TableHead scope="col">{t('admins.column.systemRole')}</TableHead>
              <TableHead scope="col">{t('admins.column.factors')}</TableHead>
              <TableHead scope="col">{t('admins.column.change')}</TableHead>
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
                <TableCell data-system-role={account.systemRole}>{account.systemRole}</TableCell>
                <FactorsCell factors={account.factors} />
                <TableCell>
                  {/* The key resets the selection when a refresh brings a new role. */}
                  <RoleControl
                    key={account.systemRole}
                    account={account}
                    pending={change.isPending}
                    onChange={(role) => setChanging({ account, role })}
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {accounts.hasNextPage && (
        <Button type="button" variant="outline" onClick={() => void accounts.fetchNextPage()} disabled={accounts.isFetchingNextPage}>
          {t('admins.more')}
        </Button>
      )}
      {changing !== null && (
        <ChangeDialog change={changing} pending={change.isPending} onConfirm={() => change.mutate(changing)} onClose={() => setChanging(null)} />
      )}
    </>
  );
}
