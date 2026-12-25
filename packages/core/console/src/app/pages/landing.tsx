import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { meQuery } from '../client.js';
import { AppLink, PageTitle } from '../components.js';
import { APP_TITLE, t } from '../messages.js';
import { Card, CardHeader, CardTitle } from '../ui/card.js';

const ENTRY_LINK = 'underline-offset-4 hover:underline';

/**
 * The Apps page: `/` when `console.links` has entries. It lists the console first, then each link in its order.
 * The route sends `/` to `/home` when the setting has no entry.
 */
export function LandingPage() {
  // The app route loads `GET /v1/me` before this page shows, so the data is in the cache.
  const links = useQuery(meQuery).data?.console.links ?? [];
  return (
    <>
      <PageTitle>{t('landing.title')}</PageTitle>
      <ul className="grid gap-3 sm:grid-cols-2">
        <li>
          <Card className="py-4">
            <CardHeader className="px-4">
              <CardTitle>
                <Link to="/home" className={ENTRY_LINK}>
                  {APP_TITLE}
                </Link>
              </CardTitle>
            </CardHeader>
          </Card>
        </li>
        {links.map((link, index) => (
          <li key={`${index}:${link.href}`}>
            <Card className="py-4">
              <CardHeader className="px-4">
                <CardTitle>
                  <AppLink link={link} className={ENTRY_LINK} />
                </CardTitle>
              </CardHeader>
            </Card>
          </li>
        ))}
      </ul>
    </>
  );
}
