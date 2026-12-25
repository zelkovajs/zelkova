import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import type { Me } from '../api.js';
import { meQuery } from '../client.js';
import { ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import { t } from '../messages.js';
import { permissionGroups } from '../oauth.js';
import { Badge } from '../ui/badge.js';
import { SignInMethods } from './account-security.js';

/** The profile of the person from `GET /v1/me`: the account, the roles and the permissions by namespace. */
function Profile({ me }: { me: Me }) {
  const { account, access } = me;
  const groups = permissionGroups(access.permissions);
  return (
    <>
      <section aria-labelledby="account-profile">
        <SectionTitle id="account-profile">{t('account.profile')}</SectionTitle>
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted-foreground">{t('account.name')}</dt>
          <dd className="break-all">{account.displayName}</dd>
          {account.email !== null && (
            <>
              <dt className="text-muted-foreground">{t('account.email')}</dt>
              <dd className="break-all">{account.email}</dd>
            </>
          )}
          <dt className="text-muted-foreground">{t('account.systemRole')}</dt>
          <dd data-system-role={account.systemRole}>{account.systemRole}</dd>
          <dt className="text-muted-foreground">{t('account.appRoles')}</dt>
          <dd>
            {account.appRoles.length === 0 ? (
              <span className="text-muted-foreground">{t('account.noRoles')}</span>
            ) : (
              <ul className="flex flex-wrap gap-1" aria-label={t('account.appRoles')}>
                {account.appRoles.map((role) => {
                  // Access management ignores a role that the roles file no longer defines.
                  const ignored = access.ignoredRoles.includes(role);
                  return (
                    <li key={role}>
                      <Badge variant={ignored ? 'destructive' : 'outline'} data-role={role}>
                        {role}
                        {ignored && <span>({t('account.ignoredRole')})</span>}
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            )}
          </dd>
        </dl>
      </section>

      <section aria-labelledby="account-permissions">
        <SectionTitle id="account-permissions">{t('account.permissions')}</SectionTitle>
        {groups.length === 0 ? (
          <p className="text-muted-foreground">{t('account.noPermissions')}</p>
        ) : (
          <div className="grid gap-3">
            {groups.map((group) => (
              <section key={group.namespace} aria-label={group.namespace} className="grid gap-1">
                <h3 className="text-sm font-semibold">{group.namespace}</h3>
                <ul className="flex flex-wrap gap-1">
                  {group.permissions.map((permission) => (
                    <li key={permission}>
                      <Badge variant="secondary" className="font-mono">
                        {permission}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </section>
    </>
  );
}

/**
 * `/account`: the profile of the person, their permissions by namespace and their sign-in
 * methods. Each person sees the page. The Connections page shows the connected clients and
 * the chat accounts, and this page links to them.
 */
export function AccountPage() {
  const me = useQuery(meQuery);
  return (
    <>
      <PageTitle>{t('account.title')}</PageTitle>
      {me.isPending ? <Loading /> : me.isError ? <ErrorMessage error={me.error} /> : <Profile me={me.data} />}
      <SignInMethods />
      <section aria-labelledby="account-connected">
        <SectionTitle id="account-connected">{t('connections.asYou')}</SectionTitle>
        <p>
          {t('account.connectedMoved')}{' '}
          <Link to="/connections" hash="connected-as-you" className="underline">
            {t('account.connectedLink')}
          </Link>
        </p>
      </section>
    </>
  );
}
