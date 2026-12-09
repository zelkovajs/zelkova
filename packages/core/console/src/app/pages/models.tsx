import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { FormEvent } from 'react';

import { ApiError, BUDGET_LIMIT_MAX, BUDGET_SCOPES, USAGE_GROUPS } from '../api.js';
import type { Budget, BudgetList, BudgetScope, ModelList, ModelView, UsageReport } from '../api.js';
import { LIST_REFRESH_MS, api } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import { formatTime, formatUsd } from '../format.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';
import { NativeSelect, NativeSelectOption } from '../ui/native-select.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const MODELS_KEY = ['admin-models'] as const;
const BUDGETS_KEY = ['admin-budgets'] as const;
const USAGE_KEY = 'admin-usage';

type UsageGroup = (typeof USAGE_GROUPS)[number];

/** The path of one budget. `*` needs no escape, and the server also takes `%2A`. */
function budgetPath(scope: BudgetScope, target: string): string {
  return `/v1/admin/budgets/${scope}/${encodeURIComponent(target)}`;
}

/** The current month in UTC, `YYYY-MM`. The usage report counts calendar months in UTC. */
function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

function targetText(target: string): string {
  return target === '*' ? t('models.budget.defaultTarget') : target;
}

/**
 * `/admin/models`: the registered models with their allowed setting, the budgets, and the
 * usage of a month. The navigation shows the page only to a caller with `zelkova:models`.
 * The API checks the permission, and a `403` names it. The page reads the models first,
 * so a person without the permission sees one message.
 */
export function ModelsPage() {
  const models = useQuery({
    queryKey: MODELS_KEY,
    queryFn: async ({ signal }) => (await api.request<ModelList>('/v1/admin/models', { signal })).items,
    refetchInterval: LIST_REFRESH_MS,
  });
  if (models.isPending) return <Loading />;
  // A failed refresh keeps the last list, so the budget form and the usage choices stay.
  if (models.data === undefined) {
    return (
      <>
        <PageTitle>{t('models.title')}</PageTitle>
        <ErrorMessage error={models.error} />
      </>
    );
  }
  return (
    <>
      <PageTitle>{t('models.title')}</PageTitle>
      {models.isError && <ErrorMessage error={models.error} />}
      <ModelsSection models={models.data} />
      <BudgetsSection />
      <UsageSection />
    </>
  );
}

/** Each registered model, its state and its allowed setting, with the control to change the setting. */
function ModelsSection({ models }: { models: readonly ModelView[] }) {
  const queryClient = useQueryClient();
  const setAllowed = useMutation({
    mutationFn: ({ name, allowed }: { name: string; allowed: boolean }) =>
      api.request<null>(`/v1/admin/models/${encodeURIComponent(name)}`, { method: 'PUT', body: { allowed } }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: MODELS_KEY }),
  });
  // A new instance allows no model, so each run fails until an administrator allows one.
  const notAllowed = models.filter((model) => !model.allowed).map((model) => model.name);
  return (
    <section aria-labelledby="models-models">
      {notAllowed.length > 0 && (
        <Alert variant="destructive" className="mb-4" data-models-not-allowed={notAllowed.join(' ')}>
          <AlertTitle>{t('models.notAllowedTitle')}</AlertTitle>
          <AlertDescription>
            <p>{t('models.notAllowedNotice', { names: notAllowed.join(', ') })}</p>
          </AlertDescription>
        </Alert>
      )}
      <SectionTitle id="models-models">{t('models.models')}</SectionTitle>
      <p className="mb-3 text-sm text-muted-foreground">{t('models.allowHelp')}</p>
      {setAllowed.isError && <ErrorMessage error={setAllowed.error} />}
      {models.length === 0 ? (
        <p className="text-muted-foreground">{t('models.none')}</p>
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('models.column.name')}</TableHead>
              <TableHead scope="col">{t('models.column.kind')}</TableHead>
              <TableHead scope="col">{t('models.column.price')}</TableHead>
              <TableHead scope="col">{t('models.column.status')}</TableHead>
              <TableHead scope="col">{t('models.column.allowed')}</TableHead>
              <TableHead scope="col">{t('models.column.actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {models.map((model) => (
              <TableRow key={model.name} data-model={model.name}>
                <TableCell className="font-medium">{model.name}</TableCell>
                <TableCell>{model.kind}</TableCell>
                <TableCell>
                  {model.price === null
                    ? t('models.noPrice')
                    : t('models.price', { input: formatUsd(model.price.inputPerMTok), output: formatUsd(model.price.outputPerMTok) })}
                </TableCell>
                <TableCell>
                  <Badge variant={model.available ? 'secondary' : 'destructive'} data-model-status={model.available ? 'available' : 'unavailable'}>
                    {model.available ? t('models.status.available') : t('models.status.unavailable')}
                  </Badge>
                  {model.lastErrorCode !== null && (
                    <span className="ml-2 font-mono text-xs">
                      {model.lastErrorCode} {formatTime(model.lastErrorAt)}
                    </span>
                  )}
                </TableCell>
                <TableCell>
                  <Badge variant={model.allowed ? 'secondary' : 'destructive'} data-model-allowed={String(model.allowed)}>
                    {model.allowed ? t('models.allowed') : t('models.notAllowed')}
                  </Badge>
                </TableCell>
                <TableCell>
                  <Button
                    type="button"
                    size="sm"
                    variant={model.allowed ? 'outline' : 'default'}
                    disabled={setAllowed.isPending}
                    aria-label={t(model.allowed ? 'models.disallowLabel' : 'models.allowLabel', { name: model.name })}
                    onClick={() => setAllowed.mutate({ name: model.name, allowed: !model.allowed })}
                  >
                    {model.allowed ? t('models.disallow') : t('models.allow')}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

/** The budgets, ordered by scope and target, with the form that sets one and a control that removes one. */
function BudgetsSection() {
  const queryClient = useQueryClient();
  const budgets = useQuery({
    queryKey: BUDGETS_KEY,
    queryFn: async ({ signal }) => (await api.request<BudgetList>('/v1/admin/budgets', { signal })).items,
    refetchInterval: LIST_REFRESH_MS,
  });
  const changed = () => queryClient.invalidateQueries({ queryKey: BUDGETS_KEY });
  const setBudget = useMutation({
    mutationFn: ({ scope, target, limitUsd }: { scope: BudgetScope; target: string; limitUsd: number }) =>
      api.request<null>(budgetPath(scope, target), { method: 'PUT', body: { limitUsd } }),
    onSuccess: changed,
  });
  const removeBudget = useMutation({
    mutationFn: (budget: Budget) => api.request<null>(budgetPath(budget.scope, budget.target), { method: 'DELETE' }),
    onSettled: changed,
  });

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const text = (name: string): string => {
      const value = form.get(name);
      return typeof value === 'string' ? value.trim() : '';
    };
    removeBudget.reset();
    setBudget.mutate(
      { scope: text('scope') as BudgetScope, target: text('target'), limitUsd: Number(text('limit')) },
      { onSuccess: () => formElement.reset() },
    );
  };

  const setError = setBudget.error;
  const busy = setBudget.isPending || removeBudget.isPending;
  let list;
  if (budgets.isPending) list = <Loading />;
  else if (budgets.isError) list = <ErrorMessage error={budgets.error} />;
  else if (budgets.data.length === 0) list = <p className="text-muted-foreground">{t('models.budgetsNone')}</p>;
  else {
    list = (
      <Table className="mb-4">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('models.budget.column.scope')}</TableHead>
            <TableHead scope="col">{t('models.budget.column.target')}</TableHead>
            <TableHead scope="col">{t('models.budget.column.limit')}</TableHead>
            <TableHead scope="col">{t('models.budget.column.updatedBy')}</TableHead>
            <TableHead scope="col">{t('models.budget.column.updatedAt')}</TableHead>
            <TableHead scope="col">{t('models.budget.column.actions')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {budgets.data.map((budget) => (
            <TableRow key={`${budget.scope}/${budget.target}`} data-budget={`${budget.scope}/${budget.target}`}>
              <TableCell>{t(`models.budget.scope.${budget.scope}` as MessageKey)}</TableCell>
              <TableCell className="font-mono break-all">{targetText(budget.target)}</TableCell>
              <TableCell>{formatUsd(budget.limitUsd)}</TableCell>
              <TableCell className="font-mono text-xs">{budget.updatedBy}</TableCell>
              <TableCell>{formatTime(budget.updatedAt)}</TableCell>
              <TableCell>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-label={t('models.budget.removeLabel', { scope: budget.scope, target: budget.target })}
                  onClick={() => {
                    setBudget.reset();
                    removeBudget.mutate(budget);
                  }}
                >
                  {t('models.budget.remove')}
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    );
  }

  return (
    <section aria-labelledby="models-budgets">
      <SectionTitle id="models-budgets">{t('models.budgets')}</SectionTitle>
      <p className="mb-3 text-sm text-muted-foreground">{t('models.budgetsHelp')}</p>
      {list}
      <form aria-label={t('models.budget.set')} className="mb-4 grid gap-3 sm:grid-cols-4" onSubmit={submit}>
        <div className="grid gap-1">
          <Label htmlFor="budget-scope">{t('models.budget.scope')}</Label>
          <NativeSelect id="budget-scope" name="scope" defaultValue="account">
            {BUDGET_SCOPES.map((scope) => (
              <NativeSelectOption key={scope} value={scope}>
                {t(`models.budget.scope.${scope}` as MessageKey)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="budget-target">{t('models.budget.target')}</Label>
          <Input id="budget-target" name="target" required maxLength={256} defaultValue="*" autoComplete="off" aria-describedby="budget-target-help" />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="budget-limit">{t('models.budget.limit')}</Label>
          <Input id="budget-limit" name="limit" type="number" required min={0} max={BUDGET_LIMIT_MAX} step="0.01" inputMode="decimal" />
        </div>
        <div className="flex items-end">
          <Button type="submit" disabled={busy}>
            {setBudget.isPending ? t('models.budget.pending') : t('models.budget.submit')}
          </Button>
        </div>
        <p id="budget-target-help" className="text-sm text-muted-foreground sm:col-span-4">
          {t('models.budget.targetHelp')}
        </p>
      </form>
      {setError !== null &&
        (setError instanceof ApiError && setError.status === 404 ? (
          <ErrorAlert>
            <p>{t('models.budget.notFound', { target: setBudget.variables?.target ?? '' })}</p>
          </ErrorAlert>
        ) : (
          <ErrorMessage error={setError} />
        ))}
      {removeBudget.isError && <ErrorMessage error={removeBudget.error} />}
    </section>
  );
}

/** The usage of one month in UTC, grouped by account, workflow or model, the highest cost first. */
function UsageSection() {
  const [month, setMonth] = useState(currentMonth);
  const [groupBy, setGroupBy] = useState<UsageGroup>('account');
  // An empty month field asks for the current month: the default of the API.
  const query = new URLSearchParams({ groupBy, ...(month !== '' ? { month } : {}) });
  const usage = useQuery({
    queryKey: [USAGE_KEY, month, groupBy],
    queryFn: ({ signal }) => api.request<UsageReport>(`/v1/admin/usage?${query.toString()}`, { signal }),
    refetchInterval: LIST_REFRESH_MS,
  });

  let report;
  if (usage.isPending) report = <Loading />;
  else if (usage.isError) report = <ErrorMessage error={usage.error} />;
  else if (usage.data.items.length === 0) report = <p className="text-muted-foreground">{t('models.usage.none', { month: usage.data.month })}</p>;
  else {
    report = (
      <Table className="mb-4">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t(`models.usage.group.${usage.data.groupBy}` as MessageKey)}</TableHead>
            <TableHead scope="col" className="text-right">{t('models.usage.column.cost')}</TableHead>
            <TableHead scope="col" className="text-right">{t('models.usage.column.inputTokens')}</TableHead>
            <TableHead scope="col" className="text-right">{t('models.usage.column.outputTokens')}</TableHead>
            <TableHead scope="col" className="text-right">{t('models.usage.column.cachedInputTokens')}</TableHead>
            <TableHead scope="col" className="text-right">{t('models.usage.column.calls')}</TableHead>
            <TableHead scope="col" className="text-right">{t('models.usage.column.failedCalls')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {usage.data.items.map((row) => (
            <TableRow key={row.key ?? ''} data-usage={row.key ?? ''}>
              <TableCell className="font-mono break-all">{row.key ?? <span className="font-sans">{t('models.usage.chat')}</span>}</TableCell>
              <TableCell className="text-right">{formatUsd(row.costUsd)}</TableCell>
              <TableCell className="text-right">{row.inputTokens.toLocaleString()}</TableCell>
              <TableCell className="text-right">{row.outputTokens.toLocaleString()}</TableCell>
              <TableCell className="text-right">{row.cachedInputTokens.toLocaleString()}</TableCell>
              <TableCell className="text-right">{row.calls.toLocaleString()}</TableCell>
              <TableCell className="text-right">{row.failedCalls.toLocaleString()}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    );
  }

  return (
    <section aria-labelledby="models-usage">
      <SectionTitle id="models-usage">{t('models.usage')}</SectionTitle>
      <div className="mb-4 grid gap-3 sm:grid-cols-4">
        <div className="grid gap-1">
          <Label htmlFor="usage-month">{t('models.usage.month')}</Label>
          <Input id="usage-month" type="month" value={month} max={currentMonth()} onChange={(event) => setMonth(event.target.value)} />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="usage-group">{t('models.usage.groupBy')}</Label>
          <NativeSelect id="usage-group" value={groupBy} onChange={(event) => setGroupBy(event.target.value as UsageGroup)}>
            {USAGE_GROUPS.map((group) => (
              <NativeSelectOption key={group} value={group}>
                {t(`models.usage.group.${group}` as MessageKey)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>
      {report}
    </section>
  );
}
