import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { FormEvent } from 'react';

import type { AdapterRegistration, AdapterRegistrationList, ChatAdapterState, RegisteredAdapter, RotatedAdapterCredential } from '../api.js';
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
import { RowActions } from '../ui/row-actions.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

const ADAPTERS_KEY = ['admin-adapters'] as const;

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
          {t('chatServices.credentialTitle', { name: shown.name })}
        </DialogTitle>
        <DialogDescription id="credential-text" className="break-all">
          {t('chatServices.credentialText', { name: shown.name })}
        </DialogDescription>
      </DialogHeader>
      <Alert variant="destructive">
        <AlertDescription>
          <p>{t('chatServices.credentialWarning')}</p>
        </AlertDescription>
      </Alert>
      <div className="grid gap-1">
        <Label htmlFor="adapter-credential">{t('chatServices.credential')}</Label>
        <div className="flex gap-2">
          <Input
            id="adapter-credential"
            readOnly
            value={shown.credential}
            className="font-mono"
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button type="button" variant="outline" onClick={() => void copyCredential()}>
            {copy === 'copied' ? t('chatServices.copied') : t('chatServices.copy')}
          </Button>
        </div>
        {copy === 'failed' && <p className="text-sm text-destructive">{t('chatServices.copyFailed')}</p>}
      </div>
      <DialogFooter>
        <Button type="button" onClick={onClose}>
          {t('chatServices.close')}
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
          {t('chatServices.revokeTitle', values)}
        </DialogTitle>
        <DialogDescription id="revoke-text" className="break-all">
          {t('chatServices.revokeText', values)}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('chatServices.cancel')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {pending ? t('chatServices.revokePending') : t('chatServices.revokeConfirm', values)}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** The text of the state of an adapter in the instance process. */
function stateText(adapter: ChatAdapterState): string {
  if (adapter.state !== 'running') return t(`chatServices.inProcess.${adapter.state}` as MessageKey);
  return adapter.instance === null
    ? t('chatServices.inProcess.runningElsewhere')
    : t('chatServices.inProcess.running', { instance: adapter.instance });
}

/** The state of each entry of `chat.adapters`. The page shows the table only if the configuration has an entry. */
function InProcessAdapters({ adapters }: { adapters: readonly ChatAdapterState[] }) {
  if (adapters.length === 0) return null;
  return (
    <section aria-labelledby="adapters-in-process">
      <SectionTitle id="adapters-in-process">{t('chatServices.inProcess')}</SectionTitle>
      <p className="mb-2 text-muted-foreground">{t('chatServices.inProcessIntro')}</p>
      <Table className="mb-4">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('chatServices.inProcess.registration')}</TableHead>
            <TableHead scope="col">{t('chatServices.inProcess.package')}</TableHead>
            <TableHead scope="col">{t('chatServices.inProcess.state')}</TableHead>
            <TableHead scope="col">{t('chatServices.inProcess.error')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {adapters.map((adapter) => (
            <TableRow key={adapter.registration} data-in-process={adapter.registration}>
              <TableCell className="font-medium break-all">{adapter.registration}</TableCell>
              <TableCell className="break-all">{adapter.package}</TableCell>
              <TableCell>
                <Badge
                  variant={adapter.state === 'running' ? 'secondary' : adapter.state === 'off' ? 'outline' : 'destructive'}
                  data-in-process-state={adapter.state}
                >
                  {stateText(adapter)}
                </Badge>
              </TableCell>
              <TableCell className="break-all">{adapter.error ?? t('chatServices.inProcess.noError')}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

/**
 * `/admin/chat-services`: the chat service adapter registrations, with add, rotate and revoke,
 * and the state of each adapter in the instance process.
 * The navigation shows the page only to a caller with `zelkova:adapters`. The API checks each
 * permission, and a `403` names the missing permission.
 */
export function ChatServicesPage() {
  const queryClient = useQueryClient();
  const [shown, setShown] = useState<ShownCredential | null>(null);
  const [revoking, setRevoking] = useState<AdapterRegistration | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [autoLink, setAutoLink] = useState(false);

  const adapters = useQuery({
    queryKey: ADAPTERS_KEY,
    queryFn: ({ signal }) => api.request<AdapterRegistrationList>(adaptersPath(), { signal }),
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
  // A failed refresh keeps the last list and the values of the form, and shows the error above them.
  if (adapters.data === undefined) {
    return (
      <>
        <PageTitle>{t('chatServices.title')}</PageTitle>
        <ErrorMessage error={adapters.error} />
      </>
    );
  }

  // One action at a time: two answers with a credential must not share the dialog.
  const busy = register.isPending || rotate.isPending || revoke.isPending;

  return (
    <>
      <PageTitle>{t('chatServices.title')}</PageTitle>
      {adapters.isError && <ErrorMessage error={adapters.error} />}
      {actionError !== null && <ErrorMessage error={actionError} />}

      <section aria-labelledby="adapters-register">
        <SectionTitle id="adapters-register">{t('chatServices.register')}</SectionTitle>
        <form aria-labelledby="adapters-register" className="grid gap-3 sm:grid-cols-4" onSubmit={submitRegister}>
          <div className="grid gap-1">
            <Label htmlFor="adapter-name">{t('chatServices.name')}</Label>
            <Input id="adapter-name" name="name" required autoComplete="off" />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="adapter-provider">{t('chatServices.provider')}</Label>
            <Input id="adapter-provider" name="provider" required autoComplete="off" />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="adapter-tenant">{t('chatServices.tenant')}</Label>
            <Input id="adapter-tenant" name="tenant" maxLength={256} autoComplete="off" />
          </div>
          <div className="flex items-end">
            <Button type="submit" disabled={busy}>
              {register.isPending ? t('chatServices.registerPending') : t('chatServices.registerSubmit')}
            </Button>
          </div>
          <div className="flex items-center gap-2 sm:col-span-4">
            <Checkbox id="adapter-auto-link" checked={autoLink} onCheckedChange={(checked) => setAutoLink(checked === true)} />
            <Label htmlFor="adapter-auto-link">{t('chatServices.autoLink')}</Label>
          </div>
        </form>
      </section>

      <section aria-labelledby="adapters-registrations">
        <SectionTitle id="adapters-registrations">{t('chatServices.registrations')}</SectionTitle>
        {adapters.data.items.length === 0 ? (
          <p className="text-muted-foreground">{t('chatServices.none')}</p>
        ) : (
          <Table className="mb-4">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('chatServices.column.name')}</TableHead>
                <TableHead scope="col">{t('chatServices.column.provider')}</TableHead>
                <TableHead scope="col">{t('chatServices.column.tenant')}</TableHead>
                <TableHead scope="col">{t('chatServices.column.autoLink')}</TableHead>
                <TableHead scope="col">{t('chatServices.column.status')}</TableHead>
                <TableHead scope="col">{t('chatServices.column.lastUsed')}</TableHead>
                <TableHead scope="col">{t('chatServices.column.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {adapters.data.items.map((registration) => (
                <TableRow key={registration.id} data-adapter-id={registration.id}>
                  <TableCell className="font-medium break-all">{registration.name}</TableCell>
                  <TableCell>{registration.provider}</TableCell>
                  <TableCell className="break-all">{registration.tenant === '' ? t('chatServices.noTenant') : registration.tenant}</TableCell>
                  <TableCell>{registration.autoLinkByEmail ? t('chatServices.yes') : t('chatServices.no')}</TableCell>
                  <TableCell>
                    <Badge
                      variant={registration.status === 'active' ? 'secondary' : 'destructive'}
                      data-adapter-status={registration.status}
                    >
                      {t(`chatServices.status.${registration.status}` as MessageKey)}
                    </Badge>
                  </TableCell>
                  <TableCell>{formatTime(registration.lastUsedAt) ?? t('chatServices.never')}</TableCell>
                  <TableCell>
                    <RowActions
                      label={t('table.rowActions', { name: registration.name })}
                      actions={[
                        registration.status === 'active' && {
                          label: t('chatServices.rotate'),
                          ariaLabel: t('chatServices.rotateLabel', { name: registration.name }),
                          disabled: busy,
                          onSelect: () => rotate.mutate(registration),
                        },
                        registration.status === 'active' && {
                          label: t('chatServices.revoke'),
                          ariaLabel: t('chatServices.revokeLabel', { name: registration.name }),
                          disabled: busy,
                          destructive: true,
                          onSelect: () => setRevoking(registration),
                        },
                      ]}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>

      <InProcessAdapters adapters={adapters.data.inProcess} />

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
