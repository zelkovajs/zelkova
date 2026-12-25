import { useIsFetching, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import type { ChangeEvent, DragEvent, FormEvent, ReactNode } from 'react';

import type { AdminAccount, AdminAccountPage } from '../../../../src/contracts/views.js';
import { ACCOUNTS_PERMISSION, ADAPTERS_PERMISSION } from '../api.js';
import type { BrowserConnection, BrowserStatus, IssuedSessionFileKey, Me } from '../api.js';
import { LIST_REFRESH_MS, accountsPath, api, browserConnectionsPath, browserConnectionsQuery, meQuery } from '../client.js';
import { CopyField, ErrorMessage, Loading, PageTitle, SectionTitle } from '../components.js';
import type { BadgeVariant } from '../components.js';
import { formatTime } from '../format.js';
import { APP_TITLE, t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';
import { NativeSelect, NativeSelectOption } from '../ui/native-select.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { DataSources } from './adapters.js';
import { ChatServices } from './chat-services.js';
import { Grants, Links } from './connected-as-you.js';

const CONNECTION_KEY = ['browser-connection'] as const;
const PEOPLE_KEY = ['browser-connection-people'] as const;

const STATUS_VARIANTS: Record<BrowserStatus, BadgeVariant> = {
  'needs-login': 'outline',
  active: 'secondary',
  expired: 'destructive',
};

/** Each person account, for the owner names and the owner select. It needs `zelkova:accounts`. */
async function allPeople(signal: AbortSignal): Promise<AdminAccount[]> {
  const items: AdminAccount[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.request<AdminAccountPage>(accountsPath('person', 200, cursor), { signal });
    items.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return items;
}

/** The person accounts, or `undefined` for a person without `zelkova:accounts`. */
function usePeople(permissions: readonly string[]): AdminAccount[] | undefined {
  const people = useQuery({
    queryKey: PEOPLE_KEY,
    queryFn: ({ signal }) => allPeople(signal),
    // The list loads once, as on the Schedules page. A large instance has many pages of people.
    enabled: permissions.includes(ADAPTERS_PERMISSION) && permissions.includes(ACCOUNTS_PERMISSION),
  });
  return people.data;
}

/** The display name of the owner. Without the list of people, an unknown owner shows as its account ID. */
function ownerName(owner: string | null, me: Me | undefined, people: readonly AdminAccount[] | undefined): string {
  if (owner === null) return t('connections.noOwner');
  if (owner === me?.account.id) return me.account.displayName;
  return people?.find((person) => person.id === owner)?.displayName ?? owner;
}

export function ConnectionStatus({ connection }: { connection: BrowserConnection }) {
  return (
    <Badge variant={STATUS_VARIANTS[connection.status]} data-browser-status={connection.status}>
      {t(`connections.status.${connection.status}` as MessageKey)}
    </Badge>
  );
}

function lastCheckText(connection: BrowserConnection): string {
  const { lastCheck } = connection;
  if (lastCheck === null) return t('connections.neverChecked');
  const time = formatTime(lastCheck.at) ?? lastCheck.at;
  return lastCheck.ok ? t('connections.checkPassed', { time }) : t('connections.checkFailed', { time });
}

function checkText(connection: BrowserConnection): string {
  const { check } = connection;
  return check === null ? t('connections.noCheck') : t('connections.checkAt', { cron: check.cron, zone: check.timezone });
}

/** The browser connections that the person sees, from `GET /v1/browser-connections`. */
function WebsiteLogins({ items, permissions, error }: { items: readonly BrowserConnection[]; permissions: readonly string[]; error: unknown }) {
  const me = useQuery(meQuery).data;
  const people = usePeople(permissions);
  return (
    <>
      {/* A failed refresh keeps the last list, and shows the error above it. */}
      {error !== null && <ErrorMessage error={error} />}
      {items.length === 0 ? (
        error === null && (
          <p className="text-muted-foreground" data-connections-empty>
            {t('connections.none')}
          </p>
        )
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('connections.column.name')}</TableHead>
              <TableHead scope="col">{t('connections.column.adapter')}</TableHead>
              <TableHead scope="col">{t('connections.column.origins')}</TableHead>
              <TableHead scope="col">{t('connections.column.owner')}</TableHead>
              <TableHead scope="col">{t('connections.column.status')}</TableHead>
              <TableHead scope="col">{t('connections.column.lastCheck')}</TableHead>
              <TableHead scope="col">{t('connections.column.check')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((connection) => (
              <TableRow key={connection.name} data-browser-connection={connection.name}>
                <TableCell className="font-medium">
                  <Link to="/connections/$name" params={{ name: connection.name }} className="underline-offset-4 hover:underline">
                    {connection.name}
                  </Link>
                </TableCell>
                <TableCell>{connection.adapter}</TableCell>
                <TableCell className="font-mono text-xs break-all">{connection.origins.join(', ')}</TableCell>
                <TableCell>{ownerName(connection.owner, me, people)}</TableCell>
                <TableCell>
                  <ConnectionStatus connection={connection} />
                </TableCell>
                <TableCell>{lastCheckText(connection)}</TableCell>
                <TableCell className="font-mono text-xs">{checkText(connection)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}

/** One section of the Connections page. Its ID is also the hash of its address. */
function ConnectionsSection({ id, title, intro, children }: { id: string; title: string; intro: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id}>
      <SectionTitle level={3} id={id}>
        {title}
      </SectionTitle>
      <p className="mb-3 text-sm text-muted-foreground">{intro}</p>
      {children}
    </section>
  );
}

/**
 * Scrolls to the section of the hash again after the first load of each section. The router
 * scrolls before the lists above the section have their rows. A later refresh does not scroll:
 * a failed query is `pending` again during each refresh, so this hook reads the update counts.
 */
function useScrollToHash(): void {
  const hash = useLocation({ select: (location) => location.hash });
  const loaded = useIsFetching({ predicate: ({ state }) => state.dataUpdateCount + state.errorUpdateCount === 0 }) === 0;
  useEffect(() => {
    if (loaded && hash !== '') document.getElementById(hash)?.scrollIntoView();
  }, [hash, loaded]);
}

/**
 * `/connections`: each connection in two parts. The first part holds what the application
 * connects to. A person with `zelkova:adapters` sees all of it, and each other person sees only
 * the browser connections that they own. The second part holds what acts as the person, and
 * each person sees it.
 */
export function ConnectionsPage() {
  const permissions = useQuery(meQuery).data?.access.permissions ?? [];
  const administrator = permissions.includes(ADAPTERS_PERMISSION);
  const logins = useQuery(browserConnectionsQuery);
  useScrollToHash();
  const items = logins.data ?? [];
  // A new try after a failed first load has no error yet. The section stays during that try.
  const loginsFailed = logins.isError || (logins.data === undefined && logins.errorUpdateCount > 0);
  const showLogins = administrator || items.length > 0 || loginsFailed;
  return (
    <>
      <PageTitle>{t('connections.title')}</PageTitle>
      {showLogins && (
        <section aria-labelledby="app-connects-to">
          <SectionTitle id="app-connects-to">{t('connections.appConnectsTo', { app: APP_TITLE })}</SectionTitle>
          <ConnectionsSection id="website-logins" title={t('connections.logins')} intro={t('connections.loginsIntro')}>
            {logins.isPending ? <Loading /> : <WebsiteLogins items={items} permissions={permissions} error={logins.error} />}
          </ConnectionsSection>
          {administrator && (
            <>
              <ConnectionsSection id="data-sources" title={t('adapters.title')} intro={t('adapters.intro')}>
                <DataSources />
              </ConnectionsSection>
              <ConnectionsSection id="chat-services" title={t('chatServices.title')} intro={t('chatServices.intro')}>
                <ChatServices />
              </ConnectionsSection>
            </>
          )}
        </section>
      )}
      <section aria-labelledby="connected-as-you" className="mt-10">
        <SectionTitle id="connected-as-you">{t('connections.asYou')}</SectionTitle>
        <ConnectionsSection id="connected-clients" title={t('account.grants')} intro={t('account.grantsIntro', { app: APP_TITLE })}>
          <Grants />
        </ConnectionsSection>
        <ConnectionsSection id="chat-accounts" title={t('account.links')} intro={t('account.linksIntro')}>
          <Links />
        </ConnectionsSection>
      </section>
    </>
  );
}

/**
 * The upload of a session file: a file input, and a zone that takes a dropped file (#913).
 * The page reads the file only in memory.
 */
function SessionFileInput({ id, pending, onFile }: { id: string; pending: boolean; onFile: (file: File) => void }) {
  const choose = (event: ChangeEvent<HTMLInputElement>): void => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (file !== undefined) onFile(file);
  };
  return (
    <div
      className="grid gap-1 rounded-md border border-dashed p-3"
      data-session-file-drop
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event: DragEvent<HTMLDivElement>) => {
        // Without preventDefault, the browser opens the dropped file.
        event.preventDefault();
        const file = event.dataTransfer.files[0];
        if (file !== undefined && !pending) onFile(file);
      }}
    >
      <Label htmlFor={id}>{t('connections.fileUpload')}</Label>
      <p className="text-sm text-muted-foreground">{t('connections.fileDrop')}</p>
      <Input id={id} type="file" accept=".json,application/json" disabled={pending} onChange={choose} />
    </div>
  );
}

/**
 * The dialog of a session file (#887, #913): the command with the ticket, and the upload.
 * The dialog stays open for the upload, and shows the result of the session check.
 */
function SessionFileDialog({
  connection,
  issued,
  pending,
  notice,
  error,
  onFile,
  onClose,
}: {
  connection: BrowserConnection;
  issued: IssuedSessionFileKey;
  pending: boolean;
  notice: MessageKey | null;
  error: unknown;
  onFile: (file: File) => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      aria-labelledby="session-file-title"
      aria-describedby="session-file-text"
      onClose={onClose}
      // A file dropped beside the zone must not make the browser open the file in place of the console.
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => event.preventDefault()}
    >
      <DialogHeader>
        <DialogTitle id="session-file-title" className="break-all">
          {t('connections.fileTitle', { name: connection.name })}
        </DialogTitle>
        <DialogDescription id="session-file-text">
          {t('connections.fileText', { time: formatTime(issued.expiresAt) ?? issued.expiresAt })}
        </DialogDescription>
      </DialogHeader>
      <CopyField id="session-file-command" label={t('connections.command')} value={issued.command} failedText={t('connections.copyFailed')} copyLabel={t('connections.copyCommand')} />
      <SessionFileInput id="session-file-dialog-upload" pending={pending} onFile={onFile} />
      {error !== null && <ErrorMessage error={error} />}
      {notice !== null && (
        <Alert data-session-file-result>
          <AlertDescription>
            <p>{t(notice)}</p>
          </AlertDescription>
        </Alert>
      )}
      <DialogFooter>
        <Button type="button" onClick={onClose}>
          {t('connections.close')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** The confirmation of a log out. It names the connection. */
function LogOutDialog({ name, pending, onConfirm, onClose }: { name: string; pending: boolean; onConfirm: () => void; onClose: () => void }) {
  return (
    <Dialog aria-labelledby="log-out-title" aria-describedby="log-out-text" onClose={onClose}>
      <DialogHeader>
        <DialogTitle id="log-out-title" className="break-all">
          {t('connections.logOutTitle', { name })}
        </DialogTitle>
        <DialogDescription id="log-out-text">{t('connections.logOutText', { name })}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          {t('connections.cancel')}
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm} disabled={pending}>
          {t('connections.logOutConfirm', { name })}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

type Changes = { owner?: string | null; check?: { cron: string; timezone: string } | null };

/**
 * The forms of an administrator: the owner and the check setting. Each form sends
 * `PATCH /v1/browser-connections/<name>` with one field.
 */
function AdminForms({
  connection,
  people,
  pending,
  onSave,
}: {
  connection: BrowserConnection;
  people: readonly AdminAccount[] | undefined;
  pending: boolean;
  onSave: (changes: Changes) => void;
}) {
  const [owner, setOwner] = useState(connection.owner ?? '');
  const [cron, setCron] = useState(connection.check?.cron ?? '');
  const [timezone, setTimezone] = useState(connection.check?.timezone ?? 'UTC');
  const saveOwner = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    onSave({ owner: owner.trim() === '' ? null : owner.trim() });
  };
  const saveCheck = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (cron.trim() !== '') onSave({ check: { cron: cron.trim(), timezone: timezone.trim() === '' ? 'UTC' : timezone.trim() } });
  };
  // Only an active person can become the owner. The current owner stays in the list, so the select shows it.
  const choices = (people ?? []).filter((person) => person.status === 'active' || person.id === connection.owner);
  return (
    <>
      <section aria-labelledby="connection-owner">
        <SectionTitle id="connection-owner">{t('connections.ownerTitle')}</SectionTitle>
        <form className="grid max-w-md gap-2" onSubmit={saveOwner}>
          <Label htmlFor="connection-owner-field">{t('connections.owner')}</Label>
          {people === undefined ? (
            <Input id="connection-owner-field" value={owner} onChange={(event) => setOwner(event.target.value)} autoComplete="off" placeholder={t('connections.ownerId')} />
          ) : (
            <NativeSelect id="connection-owner-field" value={owner} onChange={(event) => setOwner(event.target.value)}>
              <NativeSelectOption value="">{t('connections.noOwner')}</NativeSelectOption>
              {choices.map((person) => (
                <NativeSelectOption key={person.id} value={person.id}>
                  {person.email === null ? person.displayName : `${person.displayName} (${person.email})`}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
          <p className="text-sm text-muted-foreground">{t('connections.ownerHelp')}</p>
          <div>
            <Button type="submit" disabled={pending}>
              {t('connections.saveOwner')}
            </Button>
          </div>
        </form>
      </section>
      <section aria-labelledby="connection-check">
        <SectionTitle id="connection-check">{t('connections.checkTitle')}</SectionTitle>
        <form className="grid max-w-md gap-2" onSubmit={saveCheck}>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1">
              <Label htmlFor="connection-cron">{t('connections.cron')}</Label>
              <Input id="connection-cron" className="font-mono" value={cron} onChange={(event) => setCron(event.target.value)} autoComplete="off" />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="connection-timezone">{t('connections.timezone')}</Label>
              <Input id="connection-timezone" value={timezone} onChange={(event) => setTimezone(event.target.value)} autoComplete="off" />
            </div>
          </div>
          <p className="text-sm text-muted-foreground">{t('connections.cronHelp')}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={pending || cron.trim() === ''}>
              {t('connections.saveCheck')}
            </Button>
            {connection.check !== null && (
              <Button type="button" variant="outline" disabled={pending} onClick={() => onSave({ check: null })}>
                {t('connections.removeCheck')}
              </Button>
            )}
          </div>
        </form>
      </section>
    </>
  );
}

/**
 * `/connections/<name>`: one browser connection, from `GET /v1/browser-connections/<name>`.
 * The owner and an administrator log it in and log it out. The page shows two ways to log
 * in: "Log in here" opens the login view, and "Log in on your computer" opens the dialog of
 * the session file (#912). An administrator also changes the owner and the check setting.
 * After a saved session, the login view opens this page with `loginDone`.
 */
export function ConnectionPage({ name, loginDone = false }: { name: string; loginDone?: boolean }) {
  const queryClient = useQueryClient();
  const me = useQuery(meQuery).data;
  const permissions = me?.access.permissions ?? [];
  const admin = permissions.includes(ADAPTERS_PERMISSION);
  const people = usePeople(permissions);
  const connection = useQuery({
    queryKey: [...CONNECTION_KEY, name],
    queryFn: ({ signal }) => api.request<BrowserConnection>(browserConnectionsPath(name), { signal }),
    refetchInterval: LIST_REFRESH_MS,
  });
  const [fileKey, setFileKey] = useState<IssuedSessionFileKey | null>(null);
  const [confirmLogOut, setConfirmLogOut] = useState(false);
  const [notice, setNotice] = useState<MessageKey | null>(loginDone ? 'connections.loginDone' : null);
  const [actionError, setActionError] = useState<unknown>(null);

  const changed = async (next: MessageKey): Promise<void> => {
    setActionError(null);
    setNotice(next);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: CONNECTION_KEY }),
      queryClient.invalidateQueries({ queryKey: browserConnectionsQuery.queryKey }),
    ]);
  };
  const failed = (error: unknown): void => {
    setNotice(null);
    setActionError(error);
  };
  const save = useMutation({
    mutationFn: (changes: Changes) => api.request<BrowserConnection>(browserConnectionsPath(name), { method: 'PATCH', body: changes }),
    onSuccess: () => changed('connections.saved'),
    onError: failed,
  });
  const logOut = useMutation({
    mutationFn: () => api.request<null>(browserConnectionsPath(name, 'session'), { method: 'DELETE' }),
    onSuccess: () => {
      setConfirmLogOut(false);
      return changed('connections.loggedOut');
    },
    onError: (error) => {
      setConfirmLogOut(false);
      failed(error);
    },
  });
  const createFileKey = useMutation({
    mutationFn: () => api.request<IssuedSessionFileKey>(browserConnectionsPath(name, 'session-file-keys'), { method: 'POST', body: {} }),
    onSuccess: (result) => {
      setActionError(null);
      setNotice(null);
      setFileKey(result);
    },
    onError: failed,
  });
  // The page reads the file only in memory, and keeps no copy after the request.
  const uploadFile = useMutation({
    mutationFn: (file: unknown) => api.request<BrowserConnection>(browserConnectionsPath(name, 'session-file'), { method: 'PUT', body: file }),
    gcTime: 0,
    onSuccess: () => changed('connections.fileUploaded'),
    onError: failed,
  });
  const sendFile = async (file: File): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      setActionError(null);
      setNotice('connections.fileNotJson');
      return;
    }
    uploadFile.mutate(parsed);
  };

  if (connection.isPending) return <Loading />;
  if (connection.data === undefined) {
    return (
      <>
        <PageTitle>{name}</PageTitle>
        <ErrorMessage error={connection.error} />
      </>
    );
  }
  const view = connection.data;
  const owner = view.owner === null ? undefined : people?.find((person) => person.id === view.owner);
  // A schedule runs as the owner. With no owner or a suspended owner, the check does not run.
  const checkStopped = view.check !== null && (view.owner === null || owner?.status === 'suspended');
  // A reactivation of the owner does not turn on the check record that the suspension paused (#607).
  const checkPaused = !checkStopped && view.check?.paused === true;
  const pending = save.isPending || logOut.isPending || createFileKey.isPending || uploadFile.isPending;
  return (
    <>
      <PageTitle>{view.name}</PageTitle>
      <p className="mb-4">
        <Link to="/connections" className="text-sm underline-offset-4 hover:underline">
          {t('connections.back')}
        </Link>
      </p>
      {connection.isError && <ErrorMessage error={connection.error} />}
      {actionError !== null && <ErrorMessage error={actionError} />}
      {notice !== null && (
        <Alert className="my-4" data-connection-notice>
          <AlertDescription>
            <p>{t(notice)}</p>
          </AlertDescription>
        </Alert>
      )}
      {view.status === 'expired' && (
        <Alert variant="destructive" className="my-4" data-connection-expired>
          <AlertDescription>
            <p>{t('connections.expiredNotice', { name: view.name, time: formatTime(view.expiredAt) ?? t('connections.unknownTime') })}</p>
          </AlertDescription>
        </Alert>
      )}
      {!view.inUse && (
        <Alert className="my-4">
          <AlertDescription>
            <p>{t('connections.notInUse')}</p>
          </AlertDescription>
        </Alert>
      )}
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-muted-foreground">{t('connections.column.status')}</dt>
        <dd>
          <ConnectionStatus connection={view} />
        </dd>
        <dt className="text-muted-foreground">{t('connections.column.adapter')}</dt>
        <dd>{view.adapter}</dd>
        <dt className="text-muted-foreground">{t('connections.column.origins')}</dt>
        <dd className="font-mono text-xs break-all">{view.origins.join(', ')}</dd>
        <dt className="text-muted-foreground">{t('connections.loginUrl')}</dt>
        <dd className="font-mono text-xs break-all">{view.loginUrl}</dd>
        <dt className="text-muted-foreground">{t('connections.column.owner')}</dt>
        <dd data-connection-owner>{ownerName(view.owner, me, people)}</dd>
        <dt className="text-muted-foreground">{t('connections.column.lastCheck')}</dt>
        <dd>{lastCheckText(view)}</dd>
        <dt className="text-muted-foreground">{t('connections.column.check')}</dt>
        <dd data-connection-check>
          <span className="font-mono text-xs">{checkText(view)}</span>
          {checkStopped && <span className="ml-2 text-destructive">{t('connections.checkStopped')}</span>}
          {checkPaused && <span className="ml-2 text-destructive">{t('connections.checkPaused')}</span>}
        </dd>
        <dt className="text-muted-foreground">{t('connections.session')}</dt>
        <dd>
          {view.session === null
            ? t('connections.noSession')
            : t('connections.sessionSaved', {
                time: formatTime(view.session.updatedAt) ?? view.session.updatedAt,
                by: view.session.updatedBy === null ? t('connections.byRun') : ownerName(view.session.updatedBy, me, people),
              })}
        </dd>
      </dl>
      <section aria-labelledby="connection-login">
        <SectionTitle id="connection-login">{t('connections.loginTitle')}</SectionTitle>
        <div className="grid gap-6 sm:grid-cols-2">
          <div className="grid content-start gap-2" data-login-way="here">
            <p className="text-sm text-muted-foreground">{t('connections.loginHereHelp')}</p>
            <div>
              <Button asChild>
                <Link to="/connections/$name/login" params={{ name: view.name }}>
                  {t('connections.loginHere')}
                </Link>
              </Button>
            </div>
          </div>
          <div className="grid content-start gap-2" data-login-way="computer">
            <p className="text-sm text-muted-foreground">{t('connections.loginOnComputerHelp')}</p>
            <div>
              <Button type="button" disabled={pending} onClick={() => createFileKey.mutate()}>
                {t('connections.loginOnComputer')}
              </Button>
            </div>
            <SessionFileInput id="session-file-upload" pending={pending} onFile={(file) => void sendFile(file)} />
          </div>
        </div>
        {view.session !== null && (
          <div className="mt-4">
            <Button type="button" variant="destructive" disabled={pending} onClick={() => setConfirmLogOut(true)}>
              {t('connections.logOut')}
            </Button>
          </div>
        )}
      </section>
      {admin && <AdminForms key={`${view.owner}:${view.check?.cron}:${view.check?.timezone}`} connection={view} people={people} pending={pending} onSave={(changes) => save.mutate(changes)} />}
      {fileKey !== null && (
        <SessionFileDialog
          connection={view}
          issued={fileKey}
          pending={pending}
          notice={notice}
          error={actionError}
          onFile={(file) => void sendFile(file)}
          onClose={() => setFileKey(null)}
        />
      )}
      {confirmLogOut && <LogOutDialog name={view.name} pending={logOut.isPending} onConfirm={() => logOut.mutate()} onClose={() => setConfirmLogOut(false)} />}
    </>
  );
}
