import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import type { AdminAccount } from '../../../../src/contracts/views.js';
import { ACCOUNTS_PERMISSION } from '../api.js';
import type { RunPage } from '../api.js';
import { LIST_REFRESH_MS, accountLabel, allAccounts, api, meQuery, runsPath } from '../client.js';
import type { RunScope } from '../client.js';
import { ErrorMessage, Loading, PageTitle, RunTable } from '../components.js';
import { t } from '../messages.js';
import { Button } from '../ui/button.js';
import { Label } from '../ui/label.js';
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from '../ui/native-select.js';

const PAGE_SIZE = 50;

/** The permission of `GET /v1/runs?all=true` and `?account=<id>`. */
const RUNS_ALL_PERMISSION = 'zelkova:runs-all';

/** The choice of the runs: My runs, All runs, or one account. The accounts need `zelkova:accounts`. */
function ScopeField({ value, accounts, onChange }: { value: RunScope; accounts: readonly AdminAccount[]; onChange: (scope: RunScope) => void }) {
  const option = (account: AdminAccount) => (
    <NativeSelectOption key={account.id} value={account.id}>
      {accountLabel(account)}
    </NativeSelectOption>
  );
  const service = accounts.filter((account) => account.kind === 'service');
  const people = accounts.filter((account) => account.kind === 'person');
  return (
    <div className="mb-4 grid max-w-sm gap-1">
      <Label htmlFor="runs-scope">{t('runs.scope')}</Label>
      <NativeSelect id="runs-scope" value={value} onChange={(event) => onChange(event.target.value as RunScope)}>
        <NativeSelectOption value="mine">{t('runs.scope.mine')}</NativeSelectOption>
        <NativeSelectOption value="all">{t('runs.scope.all')}</NativeSelectOption>
        {service.length > 0 && <NativeSelectOptGroup label={t('runs.scope.service')}>{service.map(option)}</NativeSelectOptGroup>}
        {people.length > 0 && <NativeSelectOptGroup label={t('runs.scope.people')}>{people.map(option)}</NativeSelectOptGroup>}
      </NativeSelect>
    </div>
  );
}

/**
 * `/runs`: the runs of the person, newest first. A person with `zelkova:runs-all` also
 * chooses All runs or the runs of one account. Those lists show the account and the
 * trigger of each run. SPECS.md, section "Console".
 */
export function RunsPage() {
  const permissions = useQuery(meQuery).data?.access.permissions ?? [];
  const admin = permissions.includes(RUNS_ALL_PERMISSION);
  const [scope, setScope] = useState<RunScope>('mine');
  const runs = useInfiniteQuery({
    queryKey: ['runs', 'all', scope],
    queryFn: ({ pageParam, signal }) => api.request<RunPage>(runsPath(PAGE_SIZE, pageParam, scope), { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next,
    refetchInterval: LIST_REFRESH_MS,
  });
  // Without zelkova:accounts, the choice has no accounts, and each row shows the account ID.
  const accounts = useQuery({
    queryKey: ['admin-run-accounts'],
    queryFn: ({ signal }) => allAccounts(signal),
    enabled: admin && permissions.includes(ACCOUNTS_PERMISSION),
  }).data;
  const accountName = (id: string): string => accounts?.find((account) => account.id === id)?.displayName ?? id;
  const items = runs.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <>
      <PageTitle>{t('runs.title')}</PageTitle>
      {admin && <ScopeField value={scope} accounts={accounts ?? []} onChange={setScope} />}
      {runs.isPending ? (
        <Loading />
      ) : runs.isError ? (
        <ErrorMessage error={runs.error} />
      ) : items.length === 0 ? (
        <p className="text-muted-foreground">{t(scope === 'mine' ? 'runs.none' : 'runs.noneOthers')}</p>
      ) : (
        <RunTable runs={items} {...(scope === 'mine' ? {} : { accountName })} />
      )}
      {runs.hasNextPage && (
        <Button type="button" variant="outline" onClick={() => void runs.fetchNextPage()} disabled={runs.isFetchingNextPage}>
          {t('runs.more')}
        </Button>
      )}
    </>
  );
}
