import { useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate } from '@tanstack/react-router';

import { api } from '../client.js';
import { t } from '../messages.js';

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
      <header className="top">
        <span className="brand">{t('app.title')}</span>
        <nav aria-label={t('nav.label')}>
          <Link to="/" activeOptions={{ exact: true }}>
            {t('nav.home')}
          </Link>
          <Link to="/workflows">{t('nav.workflows')}</Link>
          <Link to="/runs">{t('nav.runs')}</Link>
        </nav>
        <button type="button" className="link" onClick={() => void signOut()}>
          {t('nav.signOut')}
        </button>
      </header>
      <main>
        <Outlet />
      </main>
    </>
  );
}
