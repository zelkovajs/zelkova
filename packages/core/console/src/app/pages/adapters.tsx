import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';

import type { AdapterRegistration, AdapterRegistrationList, ConnectionList, RegisteredAdapter, RotatedAdapterCredential } from '../api.js';
import { LIST_REFRESH_MS, adaptersPath, api } from '../client.js';
import { ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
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
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const ADAPTERS_KEY = ['admin-adapters'] as const;
const CONNECTIONS_KEY = ['admin-connections'] as const;

/** A credential that the dialog shows once. The page keeps it only while the dialog is open. */
interface ShownCredential {
  name: string;
  credential: string;
}

/**
 * The dialog that shows an adapter credential once, with a copy button and a warning.
 * When the dialog closes, the page removes the credential from its state.
 */
function CredentialDialog({ shown, onClose }: { shown: ShownCredential; onClose: () => void }) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyCredential = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(shown.credential);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  };
  return (
    <Dialog aria-labelledby="credential-title" aria-describedby="credential-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="credential-title" className="break-all">
          {t('adapters.credentialTitle', { name: shown.name })}
        </DialogTitle>
        <DialogDescription id="credential-text" className="break-all">
          {t('adapters.credentialText', { name: shown.name })}
        </DialogDescription>
      </DialogHeader>
      <Alert variant="destructive">
        <AlertDescription>
          <p>{t('adapters.credentialWarning')}</p>
        </AlertDescription>
      </Alert>
      <div className="grid gap-1">
        <Label htmlFor="adapter-credential">{t('adapters.credential')}</Label>
        <div className="flex gap-2">
          <Input
            id="adapter-credential"
            readOnly
            value={shown.credential}
            className="font-mono"
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button type="button" variant="outline" onClick={() => void copyCredential()}>
            {copy === 'copied' ? t('adapters.copied') : t('adapters.copy')}
          </Button>
        </div>
        {copy === 'failed' && <p className="text-sm text-destructive">{t('adapters.copyFailed')}</p>}
      </div>
      <DialogFooter>
        <Button type="button" onClick={onClose}>
          {t('adapters.close')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** The confirmation of a revoke. It names the registration and its provider. */
function RevokeDialog({
  registration,
  pending,
  onConfirm,
  onClose,
}: {
  registration: AdapterRegistration;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const values = { name: registration.name, provider: registration.provider };
  return (
    <Dialog aria-labelledby="revoke-title" aria-describedby="revoke-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="revoke-title" className="break-all">
          {t('adapters.revokeTitle', values)}
        </DialogTitle>
        <DialogDescription id="revoke-text" className="break-all">
          {t('adapters.revokeText', values)}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('adapters.cancel')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {pending ? t('adapters.revokePending') : t('adapters.revokeConfirm', values)}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

type Status = ConnectionList['items'][number]['status'];

/** The status cell of a connection or a model. */
function StatusCell({ status }: { status: Status }) {
  return (
    <TableCell>
      <Badge variant={status === 'available' ? 'secondary' : 'destructive'} data-connection-status={status}>
        {t(`adapters.connection.status.${status}` as MessageKey)}
      </Badge>
    </TableCell>
  );
}

/** The last error cell of a connection or a model. */
function LastErrorCell({ code, at }: { code: string | null; at: string | null }) {
  return (
    <TableCell>
      {code === null ? (
        <span className="text-muted-foreground">{t('adapters.connection.noError')}</span>
      ) : (
        <>
          <span className="font-mono">{code}</span>
          <span className="ml-2 text-xs text-muted-foreground">{formatTime(at)}</span>
        </>
      )}
    </TableCell>
  );
}

/**
 * The data and storage adapters and the models of the application, from
 * `GET /v1/admin/connections`. Each list has its own section.
 */
function Connections({ enabled }: { enabled: boolean }) {
  const connections = useQuery({
    queryKey: CONNECTIONS_KEY,
    queryFn: async ({ signal }) => api.request<ConnectionList>('/v1/admin/connections', { signal }),
    refetchInterval: LIST_REFRESH_MS,
    enabled,
  });
  let items: ReactNode;
  // The page shows the models section only after the list arrives.
  let models: ReactNode = null;
  if (connections.isPending) {
    items = <Loading />;
  } else if (connections.isError) {
    items = (
      <>
        <p className="text-sm text-muted-foreground">{t('adapters.connectionsFailed')}</p>
        <ErrorMessage error={connections.error} />
      </>
    );
  } else {
    const { items: adapters, models: registered } = connections.data;
    items = adapters.length === 0 ? <p className="text-muted-foreground">{t('adapters.connectionsNone')}</p> : (
      <Table className="mb-4">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('adapters.connection.column.adapter')}</TableHead>
            <TableHead scope="col">{t('adapters.connection.column.kind')}</TableHead>
            <TableHead scope="col">{t('adapters.connection.column.secret')}</TableHead>
            <TableHead scope="col">{t('adapters.connection.column.status')}</TableHead>
            <TableHead scope="col">{t('adapters.connection.column.lastError')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {adapters.map((connection) => (
            <TableRow key={connection.adapter} data-connection={connection.adapter}>
              <TableCell className="font-medium">{connection.adapter}</TableCell>
              <TableCell>{connection.kind}</TableCell>
              <TableCell className="font-mono text-xs">
                {connection.secret ?? <span className="font-sans text-muted-foreground">{t('adapters.connection.noSecret')}</span>}
              </TableCell>
              <StatusCell status={connection.status} />
              <LastErrorCell code={connection.lastErrorCode} at={connection.lastErrorAt} />
            </TableRow>
          ))}
        </TableBody>
      </Table>
    );
    models = registered.length === 0 ? <p className="text-muted-foreground">{t('adapters.modelsNone')}</p> : (
      <Table className="mb-4">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('adapters.model.column.name')}</TableHead>
            <TableHead scope="col">{t('adapters.connection.column.kind')}</TableHead>
            <TableHead scope="col">{t('adapters.connection.column.status')}</TableHead>
            <TableHead scope="col">{t('adapters.connection.column.lastError')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {registered.map((model) => (
            <TableRow key={model.name} data-model={model.name}>
              <TableCell className="font-medium">{model.name}</TableCell>
              <TableCell>{model.kind}</TableCell>
              <StatusCell status={model.status} />
              <LastErrorCell code={model.lastErrorCode} at={model.lastErrorAt} />
            </TableRow>
          ))}
        </TableBody>
      </Table>
    );
  }
  return (
    <>
      <section aria-labelledby="adapters-connections">
        <SectionTitle id="adapters-connections">{t('adapters.connections')}</SectionTitle>
        {items}
      </section>
      {models !== null && (
        <section aria-labelledby="adapters-models">
          <SectionTitle id="adapters-models">{t('adapters.models')}</SectionTitle>
          {models}
        </section>
      )}
    </>
  );
}

/**
 * `/admin/adapters`: the chat service adapter registrations, with register, rotate and revoke,
 * and the state of each data and storage connection and each model. The navigation
 * shows the page only to a caller with `zelkova:adapters`. The API checks each permission, and a `403` names
 * the missing permission.
 */
export function AdaptersPage() {
  const queryClient = useQueryClient();
  const [shown, setShown] = useState<ShownCredential | null>(null);
  const [revoking, setRevoking] = useState<AdapterRegistration | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [autoLink, setAutoLink] = useState(false);

  const adapters = useQuery({
    queryKey: ADAPTERS_KEY,
    queryFn: async ({ signal }) => (await api.request<AdapterRegistrationList>(adaptersPath(), { signal })).items,
    refetchInterval: LIST_REFRESH_MS,
  });

  const changed = async (): Promise<void> => {
    setActionError(null);
    await queryClient.invalidateQueries({ queryKey: ADAPTERS_KEY });
  };

  // The mutations that return a credential keep no result in the cache. The dialog holds the credential.
  const register = useMutation({
    mutationFn: (body: { name: string; provider: string; tenant?: string; autoLinkByEmail: boolean }) =>
      api.request<RegisteredAdapter>(adaptersPath(), { method: 'POST', body }),
    gcTime: 0,
    onSuccess: (result) => {
      setShown({ name: result.registration.name, credential: result.credential });
      return changed();
    },
    onError: setActionError,
  });
  const rotate = useMutation({
    mutationFn: (registration: AdapterRegistration) =>
      api.request<RotatedAdapterCredential>(adaptersPath(registration.id, 'rotate'), { method: 'POST', body: {} }),
    gcTime: 0,
    onSuccess: (result, registration) => {
      setShown({ name: registration.name, credential: result.credential });
      return changed();
    },
    onError: setActionError,
  });
  const revoke = useMutation({
    mutationFn: (registration: AdapterRegistration) => api.request<null>(adaptersPath(registration.id), { method: 'DELETE' }),
    onSuccess: () => {
      setRevoking(null);
      return changed();
    },
    onError: (error) => {
      setRevoking(null);
      setActionError(error);
    },
  });

  const closeCredential = (): void => {
    setShown(null);
    register.reset();
    rotate.reset();
  };

  const submitRegister = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const text = (name: string): string => {
      const value = form.get(name);
      return typeof value === 'string' ? value.trim() : '';
    };
    const tenant = text('tenant');
    register.mutate(
      { name: text('name'), provider: text('provider'), ...(tenant !== '' ? { tenant } : {}), autoLinkByEmail: autoLink },
      {
        onSuccess: () => {
          formElement.reset();
          setAutoLink(false);
        },
      },
    );
  };

  if (adapters.isPending) return <Loading />;
  if (adapters.isError) {
    return (
      <>
        <PageTitle>{t('adapters.title')}</PageTitle>
        <ErrorMessage error={adapters.error} />
      </>
    );
  }

  // One action at a time: two answers with a credential must not share the dialog.
  const busy = register.isPending || rotate.isPending || revoke.isPending;

  return (
    <>
      <PageTitle>{t('adapters.title')}</PageTitle>
      {actionError !== null && <ErrorMessage error={actionError} />}

      <section aria-labelledby="adapters-register">
        <SectionTitle id="adapters-register">{t('adapters.register')}</SectionTitle>
        <form aria-labelledby="adapters-register" className="grid gap-3 sm:grid-cols-4" onSubmit={submitRegister}>
          <div className="grid gap-1">
            <Label htmlFor="adapter-name">{t('adapters.name')}</Label>
            <Input id="adapter-name" name="name" required autoComplete="off" />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="adapter-provider">{t('adapters.provider')}</Label>
            <Input id="adapter-provider" name="provider" required autoComplete="off" />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="adapter-tenant">{t('adapters.tenant')}</Label>
            <Input id="adapter-tenant" name="tenant" maxLength={256} autoComplete="off" />
          </div>
          <div className="flex items-end">
            <Button type="submit" disabled={busy}>
              {register.isPending ? t('adapters.registerPending') : t('adapters.registerSubmit')}
            </Button>
          </div>
          <div className="flex items-center gap-2 sm:col-span-4">
            <Checkbox id="adapter-auto-link" checked={autoLink} onCheckedChange={(checked) => setAutoLink(checked === true)} />
            <Label htmlFor="adapter-auto-link">{t('adapters.autoLink')}</Label>
          </div>
        </form>
      </section>

      <section aria-labelledby="adapters-registrations">
        <SectionTitle id="adapters-registrations">{t('adapters.registrations')}</SectionTitle>
        {adapters.data.length === 0 ? (
          <p className="text-muted-foreground">{t('adapters.none')}</p>
        ) : (
          <Table className="mb-4">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('adapters.column.name')}</TableHead>
                <TableHead scope="col">{t('adapters.column.provider')}</TableHead>
                <TableHead scope="col">{t('adapters.column.tenant')}</TableHead>
                <TableHead scope="col">{t('adapters.column.autoLink')}</TableHead>
                <TableHead scope="col">{t('adapters.column.status')}</TableHead>
                <TableHead scope="col">{t('adapters.column.lastUsed')}</TableHead>
                <TableHead scope="col">{t('adapters.column.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {adapters.data.map((registration) => (
                <TableRow key={registration.id} data-adapter-id={registration.id}>
                  <TableCell className="font-medium break-all">{registration.name}</TableCell>
                  <TableCell>{registration.provider}</TableCell>
                  <TableCell className="break-all">{registration.tenant === '' ? t('adapters.noTenant') : registration.tenant}</TableCell>
                  <TableCell>{registration.autoLinkByEmail ? t('adapters.yes') : t('adapters.no')}</TableCell>
                  <TableCell>
                    <Badge
                      variant={registration.status === 'active' ? 'secondary' : 'destructive'}
                      data-adapter-status={registration.status}
                    >
                      {t(`adapters.status.${registration.status}` as MessageKey)}
                    </Badge>
                  </TableCell>
                  <TableCell>{formatTime(registration.lastUsedAt) ?? t('adapters.never')}</TableCell>
                  <TableCell>
                    {registration.status === 'active' && (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          aria-label={t('adapters.rotateLabel', { name: registration.name })}
                          onClick={() => rotate.mutate(registration)}
                        >
                          {t('adapters.rotate')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          disabled={busy}
                          aria-label={t('adapters.revokeLabel', { name: registration.name })}
                          onClick={() => setRevoking(registration)}
                        >
                          {t('adapters.revoke')}
                        </Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>

      {/* The page reads the connections after the registrations, so a member sees one message, with zelkova:adapters. */}
      <Connections enabled={adapters.isSuccess} />

      {shown !== null && <CredentialDialog shown={shown} onClose={closeCredential} />}
      {revoking !== null && (
        <RevokeDialog
          registration={revoking}
          pending={revoke.isPending}
          onConfirm={() => revoke.mutate(revoking)}
          onClose={() => setRevoking(null)}
        />
      )}
    </>
  );
}
