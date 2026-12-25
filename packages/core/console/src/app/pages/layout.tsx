import { useEffect, useId, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate } from '@tanstack/react-router';
import type { LinkProps } from '@tanstack/react-router';
import { MenuIcon, XIcon } from 'lucide-react';

import { ACCOUNTS_PERMISSION, ADMINS_PERMISSION, LOGS_PERMISSION, MODELS_PERMISSION, ROLES_PERMISSION, SCHEDULES_PERMISSION, SECRETS_PERMISSION, isAdministrator } from '../api.js';
import type { Me } from '../api.js';
import { api, meQuery } from '../client.js';
import { AppLink } from '../components.js';
import { APP_TITLE, t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
// The docs site serves the brand files, and the console build copies this one into its assets (#766).
import markUrl from '../../../../../../docs/site/public/brand/zelkova-mark-on-primary.svg';

/**
 * The groups of the sidebar, in order. A new page adds one entry here. A page without a
 * `permission` shows to each person, and the permission `zelkova:` shows the page to each
 * administrator: a person with a `zelkova:` permission. A group without a label has one page.
 * The group Start also holds the links of `console.links`.
 */
const NAV_GROUPS = [
  {
    label: 'nav.group.start',
    pages: [
      { to: '/home', label: 'nav.home' },
      { to: '/inbox', label: 'nav.inbox' },
    ],
  },
  {
    label: 'nav.group.automation',
    pages: [
      { to: '/workflows', label: 'nav.workflows' },
      { to: '/runs', label: 'nav.runs' },
      { to: '/admin/schedules', label: 'nav.schedules', permission: SCHEDULES_PERMISSION },
    ],
  },
  { pages: [{ to: '/connections', label: 'nav.connections' }] },
  {
    label: 'nav.group.access',
    pages: [
      { to: '/admin/people', label: 'nav.people', permission: ACCOUNTS_PERMISSION },
      { to: '/admin/roles', label: 'nav.roles', permission: ROLES_PERMISSION },
      { to: '/owner/admins', label: 'nav.admins', permission: ADMINS_PERMISSION },
    ],
  },
  {
    label: 'nav.group.system',
    pages: [
      { to: '/admin/secrets', label: 'nav.secrets', permission: SECRETS_PERMISSION },
      { to: '/admin/models', label: 'nav.models', permission: MODELS_PERMISSION },
      { to: '/admin/contexts', label: 'nav.contexts', permission: 'zelkova:' },
      { to: '/admin/logs', label: 'nav.logs', permission: LOGS_PERMISSION },
      { to: '/admin/system', label: 'nav.system', permission: 'zelkova:' },
    ],
  },
] as const satisfies readonly { label?: MessageKey; pages: readonly NavPage[] }[];

interface NavPage {
  to: NonNullable<LinkProps['to']>;
  label: MessageKey;
  permission?: string;
}

/** The width where the sidebar shows beside the page: `md` of Tailwind CSS. */
const WIDE = '(min-width: 48rem)';

/**
 * The frame of each page after sign-in: the header with the signed-in account, the
 * sidebar with the navigation, and the page.
 */
export function Layout() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // The app route loads `GET /v1/me` before this frame shows, so the data is in the cache.
  const me = useQuery(meQuery).data;
  const account = me?.account;
  const permissions = me?.access.permissions ?? [];
  const links = me?.console.links ?? [];
  const [menuOpen, setMenuOpen] = useState(false);

  // On a wide screen the sidebar shows, so the menu closes. An open modal menu makes the page inert.
  useEffect(() => {
    if (!menuOpen) return;
    const wide = window.matchMedia(WIDE);
    const close = (): void => {
      if (wide.matches) setMenuOpen(false);
    };
    close();
    wide.addEventListener('change', close);
    return () => wide.removeEventListener('change', close);
  }, [menuOpen]);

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
    <div className="flex min-h-screen flex-col">
      <header className="border-b bg-muted/40">
        <div className="flex items-center gap-2 px-4 py-2 sm:gap-4">
          {/* On a narrow screen the sidebar hides, and this button opens it as a menu. */}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="md:hidden"
            aria-label={t('nav.openMenu')}
            aria-haspopup="dialog"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(true)}
          >
            <MenuIcon aria-hidden="true" />
          </Button>
          {/* The name opens `/`: the Apps page, or Home when `console.links` has no entry. */}
          {/* On a narrow screen the name gives its room first, so that the account area stays. */}
          <div className="min-w-0 flex-1">
            <Link to="/" className="flex w-fit max-w-full items-center gap-2 font-semibold">
              {/* The name beside the mark tells the page, so the mark has no text alternative. */}
              <img src={markUrl} alt="" className="size-6 shrink-0" />
              <span className="truncate">{APP_TITLE}</span>
            </Link>
          </div>
          <div className="flex min-w-0 items-center gap-2 sm:gap-4">
            {account !== undefined && (
              <div role="group" aria-label={t('nav.account')} className="flex min-w-0 flex-col items-end text-right leading-tight">
                <span className="max-w-24 truncate text-sm font-medium sm:max-w-48">{account.displayName}</span>
                {account.email !== null && (
                  // On a narrow screen the email hides, so that the header stays on one line.
                  <span className="hidden max-w-48 truncate text-xs text-muted-foreground sm:block">{account.email}</span>
                )}
              </div>
            )}
            {/* My account is in the account area, not in the sidebar: each person has the page. */}
            <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
              <Link to="/account">{t('nav.myAccount')}</Link>
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => void signOut()}>
              {t('nav.signOut')}
            </Button>
          </div>
        </div>
      </header>
      <div className="flex flex-1">
        <aside className="hidden w-56 shrink-0 border-r p-2 md:block">
          <SidebarNav links={links} permissions={permissions} />
        </aside>
        <main className="min-w-0 flex-1 p-4">
          <div className="mx-auto max-w-5xl">
            <Outlet />
          </div>
        </main>
      </div>
      {menuOpen && (
        <Dialog
          aria-label={t('nav.menu')}
          className="m-0 h-full max-h-none w-72 max-w-[calc(100%-3rem)] content-start gap-2 rounded-none p-2 sm:max-w-[calc(100%-3rem)]"
          onClose={() => setMenuOpen(false)}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="justify-self-end"
            aria-label={t('nav.closeMenu')}
            onClick={() => setMenuOpen(false)}
          >
            <XIcon aria-hidden="true" />
          </Button>
          <SidebarNav links={links} permissions={permissions} onNavigate={() => setMenuOpen(false)} />
        </Dialog>
      )}
    </div>
  );
}

const NAV_ITEM = 'w-full justify-start data-[status=active]:bg-accent data-[status=active]:font-semibold data-[status=active]:text-accent-foreground';

/** The label comes from the configuration and has no length limit, so a long label wraps inside the sidebar. */
const NAV_APP_LINK = 'h-auto min-h-8 whitespace-normal [overflow-wrap:anywhere] has-[>svg]:px-3';

/**
 * The navigation of the sidebar. Each group shows only the pages that the person can open, and
 * a group with no page hides. The link of the current page has `aria-current`.
 */
function SidebarNav({ links, permissions, onNavigate }: { links: Me['console']['links']; permissions: readonly string[]; onNavigate?: () => void }) {
  const id = useId();
  // The API checks each permission. The sidebar only hides the pages that the person cannot use.
  const visible = ({ permission }: NavPage): boolean =>
    permission === undefined || (permission === 'zelkova:' ? isAdministrator(permissions) : permissions.includes(permission));

  return (
    <nav aria-label={t('nav.label')} className="flex flex-col gap-4">
      {NAV_GROUPS.map((group, index) => {
        const label = 'label' in group ? group.label : undefined;
        const pages = (group.pages as readonly NavPage[]).filter(visible);
        if (pages.length === 0) return null;
        const list = (
          <ul className="flex flex-col gap-1">
            {pages.map((page) => (
              <li key={page.to}>
                <Button asChild variant="ghost" size="sm" className={NAV_ITEM}>
                  <Link to={page.to} onClick={onNavigate}>
                    {t(page.label)}
                  </Link>
                </Button>
              </li>
            ))}
            {label === 'nav.group.start' &&
              links.map((link, position) => (
                <li key={`${position}:${link.href}`}>
                  <Button asChild variant="ghost" size="sm" className={`${NAV_ITEM} ${NAV_APP_LINK}`}>
                    <AppLink link={link} />
                  </Button>
                </li>
              ))}
          </ul>
        );
        if (label === undefined) return <div key={index}>{list}</div>;
        return (
          <div key={index} role="group" aria-labelledby={`${id}-${index}`}>
            <p id={`${id}-${index}`} className="px-3 pb-1 text-xs font-medium text-muted-foreground">
              {t(label)}
            </p>
            {list}
          </div>
        );
      })}
    </nav>
  );
}
