import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate } from '@tanstack/react-router';

import { ACCOUNTS_PERMISSION, ADAPTERS_PERMISSION, LOGS_PERMISSION, SCHEDULES_PERMISSION } from '../api.js';
import { api, meQuery } from '../client.js';
import { APP_TITLE, t } from '../messages.js';
import { Button } from '../ui/button.js';

/**
 * The frame of each page after sign-in: the header with the navigation and the
 * signed-in account, and the page.
 */
export function Layout() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // The app route loads `GET /v1/me` before this frame shows, so the data is in the cache.
  const me = useQuery(meQuery).data;
  const account = me?.account;
  const links = me?.console.links ?? [];
  // The API checks each permission. The navigation only hides the pages that the person cannot use.
  const showPeople = me?.access.permissions.includes(ACCOUNTS_PERMISSION) ?? false;
  const showSchedules = me?.access.permissions.includes(SCHEDULES_PERMISSION) ?? false;
  const showAdapters = me?.access.permissions.includes(ADAPTERS_PERMISSION) ?? false;
  const showLogs = me?.access.permissions.includes(LOGS_PERMISSION) ?? false;

  const signOut = async (): Promise<void> => {
    try {
      await api.request('/auth/sign-out', { method: 'POST', body: {} });
    } finally {
      // The console keeps nothing of the session after sign-out.
      queryClient.clear();
      await navigate({ to: '/sign-in', replace: true });
    }
  };

  return (
    <>
      <header className="border-b bg-muted/40">
        <div className="mx-auto flex max-w-5xl items-center gap-6 px-4 py-2">
          <span className="font-semibold">{APP_TITLE}</span>
          <nav aria-label={t('nav.label')} className="flex flex-1 gap-1">
            <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
              <Link to="/" activeOptions={{ exact: true }}>
                {t('nav.home')}
              </Link>
            </Button>
            <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
              <Link to="/inbox">{t('nav.inbox')}</Link>
            </Button>
            <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
              <Link to="/workflows">{t('nav.workflows')}</Link>
            </Button>
            <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
              <Link to="/runs">{t('nav.runs')}</Link>
            </Button>
            {links.map((link, index) => (
              // A plain `a`, not the router `Link`: the page of a link is not a console page, so
              // the browser loads it in full.
              <Button key={`${index}:${link.href}`} asChild variant="ghost" size="sm">
                <a href={link.href}>{link.label}</a>
              </Button>
            ))}
            {/* The administration pages come after the links of `console.links`, which follow Runs. */}
            {showPeople && (
              <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
                <Link to="/admin/people">{t('nav.people')}</Link>
              </Button>
            )}
            {showSchedules && (
              <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
                <Link to="/admin/schedules">{t('nav.schedules')}</Link>
              </Button>
            )}
            {showAdapters && (
              <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
                <Link to="/admin/adapters">{t('nav.adapters')}</Link>
              </Button>
            )}
            {showLogs && (
              <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
                <Link to="/admin/logs">{t('nav.logs')}</Link>
              </Button>
            )}
          </nav>
          {account !== undefined && (
            <div role="group" aria-label={t('nav.account')} className="flex min-w-0 flex-col items-end text-right leading-tight">
              <span className="max-w-48 truncate text-sm font-medium">{account.displayName}</span>
              {account.email !== null && (
                // On a narrow screen the email hides, so that the header stays on one line.
                <span className="hidden max-w-48 truncate text-xs text-muted-foreground sm:block">{account.email}</span>
              )}
            </div>
          )}
          {/* My account is in the account area, not in the main navigation: each person has the page. */}
          <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
            <Link to="/account">{t('nav.myAccount')}</Link>
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => void signOut()}>
            {t('nav.signOut')}
          </Button>
        </div>
      </header>
      <main className="mx-auto max-w-5xl p-4">
        <Outlet />
      </main>
    </>
  );
}
