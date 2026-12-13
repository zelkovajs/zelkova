import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { FormEvent } from 'react';

import { ApiError } from '../api.js';
import type { SecretList, SecretReload, SecretView, SystemInfo } from '../api.js';
import { LIST_REFRESH_MS, api } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import { formatTime } from '../format.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';
import { NativeSelect, NativeSelectOption } from '../ui/native-select.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { Textarea } from '../ui/textarea.js';

const SECRETS_KEY = ['admin-secrets'] as const;

const KINDS = ['connection', 'model', 'adapter'] as const satisfies readonly SecretView['kind'][];

type Kind = SecretView['kind'];

/** The ID of the `database` secret store. With it, the page sends the value of a secret, not a reference. */
const DATABASE_STORE = 'database';

function secretPath(name: string): string {
  return `/v1/admin/secrets/${encodeURIComponent(name)}`;
}

/** The users of a secret in `details.usedBy` of the `409` of a delete. */
function usersOf(error: unknown): string[] {
  if (!(error instanceof ApiError) || error.status !== 409) return [];
  const usedBy = error.details?.['usedBy'];
  return Array.isArray(usedBy) ? usedBy.filter((item): item is string => typeof item === 'string') : [];
}

/** The error of an action. The refusal of a delete names the users of the secret. */
function ActionError({ error, name }: { error: unknown; name: string | null }) {
  const users = usersOf(error);
  if (name !== null && users.length > 0) {
    return (
      <ErrorAlert>
        <p>{t('secrets.inUse', { name, users: users.join(', ') })}</p>
      </ErrorAlert>
    );
  }
  return <ErrorMessage error={error} />;
}

/** The last read of a secret on this instance. A failed read shows its code, and says if the old value stays in use. */
function LastReadCell({ secret }: { secret: SecretView }) {
  const read = secret.lastRead;
  if (read === null) {
    return (
      <TableCell data-last-read="none">
        <span className="text-muted-foreground">{t('secrets.read.none')}</span>
      </TableCell>
    );
  }
  if (read.code === null) {
    return (
      <TableCell data-last-read="ok">
        <Badge variant="secondary">{t('secrets.read.ok')}</Badge>
        <span className="ml-2 text-xs text-muted-foreground">{formatTime(read.at)}</span>
      </TableCell>
    );
  }
  return (
    <TableCell data-last-read="failed">
      <Badge variant="destructive" className="font-mono">
        {read.code}
      </Badge>
      <span className="ml-2 text-xs text-muted-foreground">{formatTime(read.at)}</span>
      <p className="text-xs">{secret.hasValue ? t('secrets.read.oldValue') : t('secrets.read.noValue')}</p>
    </TableCell>
  );
}

/** The confirmation of a delete. It names the secret. */
function DeleteDialog({
  secret,
  valueMode,
  pending,
  onConfirm,
  onClose,
}: {
  secret: SecretView;
  valueMode: boolean;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const values = { name: secret.name };
  return (
    <Dialog aria-labelledby="secret-delete-title" aria-describedby="secret-delete-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="secret-delete-title" className="break-all">
          {t('secrets.deleteTitle', values)}
        </DialogTitle>
        <DialogDescription id="secret-delete-text" className="break-all">
          {t(valueMode ? 'secrets.deleteTextDatabase' : 'secrets.deleteText', values)}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('secrets.cancel')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {pending ? t('secrets.deletePending') : t('secrets.deleteConfirm', values)}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * `/admin/secrets`: the secrets of the deployment, from `GET /v1/admin/secrets`. With a
 * store outside Zelkova, the page sets only the reference of each secret, and never sends,
 * receives or shows a value. With the `database` store, the page sends each value once
 * from a password field, or from a text area for a value with more than one line. It then
 * clears the field. It never receives or shows a value.
 * The navigation shows the page only to a caller with `zelkova:secrets`. The API checks
 * the permission, and a `403` names it.
 */
export function SecretsPage() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<Kind>('connection');
  const [ref, setRef] = useState('');
  const [deleting, setDeleting] = useState<SecretView | null>(null);
  const [actionError, setActionError] = useState<{ error: unknown; name: string | null } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [multiline, setMultiline] = useState(false);
  const refInput = useRef<HTMLInputElement>(null);
  // The password field and the text area of the `database` store. The page shows one of
  // them. Only that field holds a value, so no React state and no mutation state keeps a
  // copy of it.
  const valueInput = useRef<HTMLInputElement>(null);
  const valueArea = useRef<HTMLTextAreaElement>(null);

  const secrets = useQuery({
    queryKey: SECRETS_KEY,
    queryFn: async ({ signal }) => api.request<SecretList>('/v1/admin/secrets', { signal }),
    refetchInterval: LIST_REFRESH_MS,
  });

  const valueMode = secrets.data?.store.id === DATABASE_STORE;

  // The master key provider does not change while the instance runs, so the page reads it once.
  const system = useQuery({
    queryKey: ['admin-system'],
    queryFn: async ({ signal }) => api.request<SystemInfo>('/v1/admin/system', { signal }),
    staleTime: Infinity,
  });

  const changed = async (message: string): Promise<void> => {
    setActionError(null);
    setNotice(message);
    await queryClient.invalidateQueries({ queryKey: SECRETS_KEY });
  };
  const failed = (error: unknown, secret: string | null = null): void => {
    setNotice(null);
    setActionError({ error, name: secret });
  };

  // A `ref` of null sends the value of the shown value field, for the `database` store.
  // The value keeps each line break of the text area.
  const save = useMutation({
    mutationFn: (body: { name: string; kind: Kind; ref: string | null }) =>
      api.request<null>(secretPath(body.name), {
        method: 'PUT',
        body:
          body.ref === null
            ? { kind: body.kind, value: (valueArea.current ?? valueInput.current)?.value ?? '' }
            : { kind: body.kind, ref: body.ref },
      }),
    onSettled: () => {
      for (const field of [valueInput.current, valueArea.current]) if (field !== null) field.value = '';
    },
    onSuccess: (_result, body) => {
      setName('');
      setKind('connection');
      setRef('');
      return changed(t(body.ref === null ? 'secrets.savedValue' : 'secrets.saved', { name: body.name }));
    },
    onError: (error) => failed(error),
  });
  const remove = useMutation({
    mutationFn: (secret: SecretView) => api.request<null>(secretPath(secret.name), { method: 'DELETE' }),
    onSuccess: (_result, secret) => {
      setDeleting(null);
      return changed(t('secrets.deleted', { name: secret.name }));
    },
    onError: (error, secret) => {
      setDeleting(null);
      failed(error, secret.name);
    },
  });
  const reload = useMutation({
    mutationFn: () => api.request<SecretReload>('/v1/admin/secrets/reload', { method: 'POST', body: {} }),
    onSuccess: (result) =>
      changed(result.changed.length === 0 ? t('secrets.reloadNone') : t('secrets.reloadChanged', { names: result.changed.join(', ') })),
    onError: (error) => failed(error),
  });

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    save.mutate({ name: name.trim(), kind, ref: valueMode ? null : ref.trim() });
  };

  /** Puts the name, the kind and the reference of a secret in the form, to replace its reference or its value. */
  const edit = (secret: SecretView): void => {
    setName(secret.name);
    setKind(secret.kind);
    setRef(secret.ref);
    (valueMode ? (valueArea.current ?? valueInput.current) : refInput.current)?.focus();
  };

  if (secrets.isPending) return <Loading />;
  // A failed refresh keeps the last list, and shows the error above it.
  if (secrets.data === undefined) {
    return (
      <>
        <PageTitle>{t('secrets.title')}</PageTitle>
        <ErrorMessage error={secrets.error} />
      </>
    );
  }

  const { items, store } = secrets.data;
  const busy = save.isPending || remove.isPending || reload.isPending;

  return (
    <>
      <PageTitle>{t('secrets.title')}</PageTitle>
      <p className="mb-4 text-muted-foreground">{t(valueMode ? 'secrets.introDatabase' : 'secrets.intro')}</p>
      {secrets.isError && <ErrorMessage error={secrets.error} />}
      {actionError !== null && <ActionError error={actionError.error} name={actionError.name} />}
      {notice !== null && (
        <Alert className="my-4" role="status">
          <AlertDescription>
            <p>{notice}</p>
          </AlertDescription>
        </Alert>
      )}

      <section aria-labelledby="secrets-store">
        <SectionTitle id="secrets-store">{t('secrets.store')}</SectionTitle>
        <dl className="mb-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
          <dt className="text-muted-foreground">{t('secrets.store.id')}</dt>
          <dd className="font-mono" data-store-id>
            {store.id}
          </dd>
          <dt className="text-muted-foreground">{t('secrets.store.state')}</dt>
          <dd>
            <Badge variant={store.state === 'unavailable' ? 'destructive' : 'secondary'} data-store-state={store.state}>
              {t(`secrets.store.state.${store.state}` as MessageKey)}
            </Badge>
            {store.code !== null && <span className="ml-2 font-mono">{store.code}</span>}
            {store.at !== null && <span className="ml-2 text-xs text-muted-foreground">{formatTime(store.at)}</span>}
          </dd>
          <dt className="text-muted-foreground">{t('secrets.masterKey')}</dt>
          <dd className="font-mono" data-master-key-provider={system.data?.masterKeyProvider}>
            {system.data?.masterKeyProvider ?? (system.isError ? <ErrorMessage error={system.error} /> : '…')}
          </dd>
        </dl>
        <p className="mb-2">{t('secrets.reloadText')}</p>
        <Button type="button" variant="outline" disabled={busy} onClick={() => reload.mutate()}>
          {reload.isPending ? t('secrets.reloadPending') : t('secrets.reload')}
        </Button>
      </section>

      <section aria-labelledby="secrets-set">
        <SectionTitle id="secrets-set">{t('secrets.set')}</SectionTitle>
        <p className="mb-3 text-sm text-muted-foreground">{t(valueMode ? 'secrets.setTextDatabase' : 'secrets.setText')}</p>
        <form aria-labelledby="secrets-set" className="grid gap-3 sm:grid-cols-[1fr_auto_2fr_auto]" onSubmit={submit}>
          <div className="grid gap-1">
            <Label htmlFor="secret-name">{t('secrets.name')}</Label>
            <Input id="secret-name" value={name} onChange={(event) => setName(event.target.value)} required maxLength={256} autoComplete="off" />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="secret-kind">{t('secrets.kind')}</Label>
            <NativeSelect id="secret-kind" value={kind} onChange={(event) => setKind(event.target.value as Kind)}>
              {KINDS.map((item) => (
                <NativeSelectOption key={item} value={item}>
                  {t(`secrets.kind.${item}` as MessageKey)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {valueMode ? (
            <div className="grid gap-1">
              <Label htmlFor="secret-value">{t('secrets.value')}</Label>
              {multiline ? (
                <Textarea id="secret-value" ref={valueArea} required rows={6} spellCheck={false} autoComplete="off" className="font-mono" />
              ) : (
                <Input id="secret-value" ref={valueInput} type="password" required autoComplete="new-password" />
              )}
            </div>
          ) : (
            <div className="grid gap-1">
              <Label htmlFor="secret-ref">{t('secrets.ref')}</Label>
              <Input
                id="secret-ref"
                ref={refInput}
                value={ref}
                onChange={(event) => setRef(event.target.value)}
                required
                maxLength={1024}
                autoComplete="off"
                placeholder="op://Zelkova/crm-db/password"
                className="font-mono"
              />
            </div>
          )}
          <div className="flex items-end">
            <Button type="submit" disabled={busy}>
              {save.isPending ? t('secrets.savePending') : t('secrets.save')}
            </Button>
          </div>
          {valueMode && (
            <div className="grid gap-1 sm:col-span-4">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="secret-multiline"
                  checked={multiline}
                  onCheckedChange={(checked) => setMultiline(checked === true)}
                  aria-describedby="secret-multiline-help"
                />
                <Label htmlFor="secret-multiline">{t('secrets.multiline')}</Label>
              </div>
              <p id="secret-multiline-help" className="text-xs text-muted-foreground">
                {t('secrets.multilineHelp')}
              </p>
            </div>
          )}
        </form>
      </section>

      <section aria-labelledby="secrets-list">
        <SectionTitle id="secrets-list">{t('secrets.list')}</SectionTitle>
        {items.length === 0 ? (
          <p className="text-muted-foreground">{t('secrets.none')}</p>
        ) : (
          <Table className="mb-4">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('secrets.column.name')}</TableHead>
                <TableHead scope="col">{t('secrets.column.kind')}</TableHead>
                <TableHead scope="col">{t('secrets.column.ref')}</TableHead>
                <TableHead scope="col">{t('secrets.column.usedBy')}</TableHead>
                <TableHead scope="col">{t('secrets.column.changed')}</TableHead>
                <TableHead scope="col">{t('secrets.column.lastRead')}</TableHead>
                <TableHead scope="col">{t('secrets.column.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((secret) => (
                <TableRow key={secret.name} data-secret={secret.name}>
                  <TableCell className="font-medium break-all">{secret.name}</TableCell>
                  <TableCell>{t(`secrets.kind.${secret.kind}` as MessageKey)}</TableCell>
                  <TableCell className="font-mono text-xs break-all" data-secret-ref>
                    {secret.ref}
                  </TableCell>
                  <TableCell className="text-xs" data-secret-users>
                    {secret.usedBy.length === 0 ? <span className="text-muted-foreground">{t('secrets.unused')}</span> : secret.usedBy.join(', ')}
                  </TableCell>
                  <TableCell>
                    <span className="font-mono text-xs">{secret.updatedBy}</span>
                    <span className="block text-xs text-muted-foreground">{formatTime(secret.updatedAt)}</span>
                  </TableCell>
                  <LastReadCell secret={secret} />
                  <TableCell>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        aria-label={t(valueMode ? 'secrets.changeValueLabel' : 'secrets.changeLabel', { name: secret.name })}
                        onClick={() => edit(secret)}
                      >
                        {t('secrets.change')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        disabled={busy}
                        aria-label={t('secrets.deleteLabel', { name: secret.name })}
                        onClick={() => setDeleting(secret)}
                      >
                        {t('secrets.delete')}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>

      {deleting !== null && (
        <DeleteDialog
          secret={deleting}
          valueMode={valueMode}
          pending={remove.isPending}
          onConfirm={() => remove.mutate(deleting)}
          onClose={() => setDeleting(null)}
        />
      )}
    </>
  );
}
