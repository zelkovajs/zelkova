import { useQuery } from '@tanstack/react-query';

import type { RoleHolder, RoleList } from '../api.js';
import { LIST_REFRESH_MS, api } from '../client.js';
import { ErrorMessage, Loading, PageTitle } from '../components.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Badge } from '../ui/badge.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

// The People page reads the same list with this key. So a role change there also refreshes this page.
const ROLES_KEY = ['admin-roles'] as const;

/** One account that holds a role: its name, its email or its kind, and a status other than active. */
function Holder({ holder }: { holder: RoleHolder }) {
  return (
    <li data-holder={holder.id}>
      <span className="font-medium">{holder.displayName}</span>
      <span className="ml-2 text-xs text-muted-foreground">{holder.email ?? t('roles.serviceAccount')}</span>
      {holder.status !== 'active' && (
        <Badge variant="outline" className="ml-2">
          {t(`people.accountStatus.${holder.status}` as MessageKey)}
        </Badge>
      )}
    </li>
  );
}

/**
 * `/admin/roles`: each role of the roles file with its permissions and the accounts that
 * hold it, from `GET /v1/admin/roles`. The page only reads: the roles file defines the
 * roles, and the People page assigns them. The navigation shows the page only to a caller
 * with `zelkova:roles`. The API checks the permission, and a `403` names it.
 */
export function RolesPage() {
  const roles = useQuery({
    queryKey: ROLES_KEY,
    queryFn: ({ signal }) => api.request<RoleList>('/v1/admin/roles', { signal }),
    refetchInterval: LIST_REFRESH_MS,
  });
  if (roles.isPending) return <Loading />;
  // A failed refresh keeps the last list, and shows the error above it.
  if (roles.data === undefined) {
    return (
      <>
        <PageTitle>{t('roles.title')}</PageTitle>
        <ErrorMessage error={roles.error} />
      </>
    );
  }
  const items = roles.data.items;
  return (
    <>
      <PageTitle>{t('roles.title')}</PageTitle>
      {roles.isError && <ErrorMessage error={roles.error} />}
      <p className="mb-3 text-sm text-muted-foreground">{t('roles.help')}</p>
      {items.length === 0 ? (
        <p className="text-muted-foreground">{t('roles.none')}</p>
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('roles.column.name')}</TableHead>
              <TableHead scope="col">{t('roles.column.permissions')}</TableHead>
              <TableHead scope="col">{t('roles.column.accounts')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((role) => (
              <TableRow key={role.name} data-role={role.name} className="align-top">
                <TableCell>
                  <span className="font-mono font-medium">{role.name}</span>
                  {role.description !== null && <p className="text-sm whitespace-normal text-muted-foreground">{role.description}</p>}
                </TableCell>
                <TableCell>
                  {role.permissions.length === 0 ? (
                    <span className="text-muted-foreground">{t('roles.noPermission')}</span>
                  ) : (
                    <ul className="font-mono text-xs">
                      {role.permissions.map((permission) => (
                        <li key={permission}>{permission}</li>
                      ))}
                    </ul>
                  )}
                </TableCell>
                <TableCell>
                  {role.accounts.length === 0 ? (
                    <span className="text-muted-foreground">{t('roles.noAccount')}</span>
                  ) : (
                    <ul>
                      {role.accounts.map((holder) => (
                        <Holder key={holder.id} holder={holder} />
                      ))}
                    </ul>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}
