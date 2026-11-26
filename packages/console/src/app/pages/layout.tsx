import { useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate } from '@tanstack/react-router';

import { api } from '../client.js';
import { t } from '../messages.js';
import { Button } from '../ui/button.js';

/** The frame of each page after sign-in: the header with the navigation, and the page. */
export function Layout() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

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
          <span className="font-semibold">{t('app.title')}</span>
          <nav aria-label={t('nav.label')} className="flex flex-1 gap-1">
            <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
              <Link to="/" activeOptions={{ exact: true }}>
                {t('nav.home')}
              </Link>
            </Button>
            <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
              <Link to="/workflows">{t('nav.workflows')}</Link>
            </Button>
            <Button asChild variant="ghost" size="sm" className="data-[status=active]:bg-accent">
              <Link to="/runs">{t('nav.runs')}</Link>
            </Button>
          </nav>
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
