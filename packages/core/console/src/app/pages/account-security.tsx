import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { encode } from 'uqr';

import { ApiError } from '../api.js';
import { api } from '../client.js';
import { ErrorAlert, ErrorMessage, Loading, SectionTitle } from '../components.js';
import { formatTime } from '../format.js';
import { t } from '../messages.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Input } from '../ui/input.js';
import { Label } from '../ui/label.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';

/** A row of `GET /auth/passkey/list-user-passkeys`, with the fields that the page shows. */
interface Passkey {
  id: string;
  name?: string | null;
  createdAt: string;
}

const passkeysQuery = {
  queryKey: ['auth', 'passkeys'],
  queryFn: ({ signal }: { signal: AbortSignal }) => api.request<Passkey[]>('/auth/passkey/list-user-passkeys', { signal }),
};

/** `GET /auth/get-session` tells if the person has two-factor sign-in. */
const sessionQuery = {
  queryKey: ['auth', 'session'],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.request<{ user: { twoFactorEnabled?: boolean | null } } | null>('/auth/get-session', { signal }),
};

/** An error of the browser or the server in a passkey ceremony. A network problem or a 5xx shows the general message. */
function PasskeyError({ error, message }: { error: unknown; message: string }) {
  if (error instanceof ApiError && (error.status === 0 || error.status >= 429)) return <ErrorMessage error={error} />;
  return (
    <ErrorAlert>
      <p>{message}</p>
    </ErrorAlert>
  );
}

/**
 * The passkeys of the person on My account: the list, the addition and the removal. The
 * addition needs a session younger than 10 minutes. Otherwise the server answers `403`
 * with `fresh_session_required`, and the page asks the person to sign in again.
 */
function Passkeys() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const passkeys = useQuery(passkeysQuery);
  const [notice, setNotice] = useState<'added' | 'removed' | null>(null);
  const [removing, setRemoving] = useState<Passkey | null>(null);

  const add = useMutation({
    mutationFn: async () => {
      const optionsJSON = await api.request<PublicKeyCredentialCreationOptionsJSON>('/auth/passkey/generate-register-options');
      const response = await startRegistration({ optionsJSON });
      await api.request('/auth/passkey/verify-registration', { method: 'POST', body: { response } });
    },
    onSuccess: () => setNotice('added'),
    onSettled: () => queryClient.invalidateQueries({ queryKey: passkeysQuery.queryKey }),
  });
  const remove = useMutation({
    mutationFn: (passkey: Passkey) => api.request('/auth/passkey/delete-passkey', { method: 'POST', body: { id: passkey.id } }),
    onSuccess: () => {
      setRemoving(null);
      setNotice('removed');
    },
    onError: () => setRemoving(null),
    onSettled: () => queryClient.invalidateQueries({ queryKey: passkeysQuery.queryKey }),
  });
  const fresh = add.error instanceof ApiError && add.error.code === 'fresh_session_required';

  const signInAgain = async (): Promise<void> => {
    try {
      await api.request('/auth/sign-out', { method: 'POST', body: {} });
    } finally {
      queryClient.clear();
      await navigate({ to: '/sign-in', search: { return: '/account' }, replace: true });
    }
  };

  if (passkeys.isPending) return <Loading />;
  if (passkeys.isError) return <ErrorMessage error={passkeys.error} />;
  const nameOf = (passkey: Passkey): string => passkey.name ?? t('security.unnamed');

  return (
    <>
      {notice !== null && (
        <Alert className="mb-4" role="status">
          <AlertDescription>
            <p>{notice === 'added' ? t('security.added') : t('security.removed')}</p>
          </AlertDescription>
        </Alert>
      )}
      {remove.isError && <ErrorMessage error={remove.error} />}
      {passkeys.data.length === 0 ? (
        <p className="mb-4 text-muted-foreground">{t('security.noPasskeys')}</p>
      ) : (
        <Table className="mb-4">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('security.column.passkey')}</TableHead>
              <TableHead scope="col">{t('security.column.created')}</TableHead>
              <TableHead scope="col">{t('account.column.actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {passkeys.data.map((passkey) => (
              <TableRow key={passkey.id} data-passkey-id={passkey.id}>
                <TableCell className="break-all whitespace-normal">{nameOf(passkey)}</TableCell>
                <TableCell>{formatTime(passkey.createdAt)}</TableCell>
                <TableCell>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    aria-label={t('security.removePasskeyLabel', { name: nameOf(passkey) })}
                    disabled={remove.isPending}
                    onClick={() => {
                      setNotice(null);
                      remove.reset();
                      setRemoving(passkey);
                    }}
                  >
                    {t('security.removePasskey')}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {fresh ? (
        <Alert className="mb-4">
          <AlertDescription>
            <p>{t('security.freshSession')}</p>
            <Button type="button" className="mt-2" onClick={() => void signInAgain()}>
              {t('security.signInAgain')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : (
        add.isError && <PasskeyError error={add.error} message={t('security.addFailed')} />
      )}
      <Button
        type="button"
        variant="outline"
        disabled={add.isPending}
        onClick={() => {
          setNotice(null);
          add.mutate();
        }}
      >
        {add.isPending ? t('security.addPending') : t('security.addPasskey')}
      </Button>
      {removing !== null && (
        <Dialog aria-labelledby="remove-passkey-title" aria-describedby="remove-passkey-text" onClose={() => setRemoving(null)}>
          <DialogHeader>
            <DialogTitle id="remove-passkey-title" className="break-all">
              {t('security.removePasskeyTitle', { name: nameOf(removing) })}
            </DialogTitle>
            <DialogDescription id="remove-passkey-text">{t('security.removePasskeyText')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRemoving(null)} disabled={remove.isPending}>
              {t('security.removePasskeyKeep')}
            </Button>
            <Button type="button" variant="destructive" onClick={() => remove.mutate(removing)} disabled={remove.isPending}>
              {t('security.removePasskeyConfirm')}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}

/**
 * The QR code of the TOTP URI as an SVG element. The Content-Security-Policy of the
 * console refuses a `data:` image, and it allows an SVG element (decision 0005).
 */
export function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text);
  let path = '';
  data.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark) path += `M${x} ${y}h1v1h-1z`;
    }),
  );
  return (
    <svg
      role="img"
      aria-label={t('security.qr')}
      viewBox={`-4 -4 ${size + 8} ${size + 8}`}
      className="size-48 bg-white"
      shapeRendering="crispEdges"
      data-qr-code=""
    >
      <path d={path} fill="black" />
    </svg>
  );
}

/** Shows the backup codes one time. */
export function BackupCodes({ codes }: { codes: readonly string[] }) {
  return (
    <section aria-labelledby="backup-codes" className="grid gap-2">
      <h3 id="backup-codes" className="text-sm font-semibold">
        {t('security.backupCodes')}
      </h3>
      <p className="text-sm">{t('security.backupCodesIntro')}</p>
      <ul className="grid grid-cols-2 gap-1 font-mono text-sm sm:grid-cols-5" aria-label={t('security.backupCodes')}>
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
    </section>
  );
}

/** The form of the password that each change of two-factor sign-in needs. */
function PasswordForm({ id, label, pending, onSubmit }: { id: string; label: string; pending: boolean; onSubmit: (password: string) => void }) {
  const [password, setPassword] = useState('');
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    onSubmit(password);
    setPassword('');
  };
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={submit}>
      <div className="grid gap-2">
        <Label htmlFor={id}>{t('security.password')}</Label>
        <Input id={id} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
      </div>
      <Button type="submit" variant="outline" disabled={pending}>
        {pending ? t('security.pending') : label}
      </Button>
    </form>
  );
}

/** The message of an error of a two-factor change. A wrong password and a wrong code have their own messages. */
function TwoFactorError({ error }: { error: unknown }) {
  const message =
    error instanceof ApiError && error.code === 'INVALID_PASSWORD'
      ? t('security.passwordFailed')
      : error instanceof ApiError && error.code === 'INVALID_CODE'
        ? t('security.codeFailed')
        : null;
  if (message === null) return <ErrorMessage error={error} />;
  return (
    <ErrorAlert>
      <p>{message}</p>
    </ErrorAlert>
  );
}

/**
 * Two-factor sign-in with TOTP on My account. The enrollment shows the QR code, the key
 * as text and the backup codes one time, and the first code from the app turns it on.
 */
function TwoFactor() {
  const queryClient = useQueryClient();
  const session = useQuery(sessionQuery);
  const [setup, setSetup] = useState<{ totpURI: string; backupCodes: string[] } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState('');
  const [notice, setNotice] = useState<'on' | 'off' | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: sessionQuery.queryKey });

  const enable = useMutation({
    mutationFn: (password: string) =>
      api.request<{ totpURI: string; backupCodes: string[] }>('/auth/two-factor/enable', { method: 'POST', body: { password } }),
    onSuccess: (result) => {
      setNotice(null);
      setSetup(result);
    },
  });
  const verify = useMutation({
    mutationFn: () => api.request('/auth/two-factor/verify-totp', { method: 'POST', body: { code: code.trim() } }),
    onSuccess: () => {
      setCodes(setup?.backupCodes ?? null);
      setSetup(null);
      setCode('');
      setNotice('on');
    },
    onSettled: refresh,
  });
  const renew = useMutation({
    mutationFn: (password: string) =>
      api.request<{ backupCodes: string[] }>('/auth/two-factor/generate-backup-codes', { method: 'POST', body: { password } }),
    onSuccess: (result) => {
      setNotice(null);
      setCodes(result.backupCodes);
    },
  });
  const disable = useMutation({
    mutationFn: (password: string) => api.request('/auth/two-factor/disable', { method: 'POST', body: { password } }),
    onSuccess: () => {
      setCodes(null);
      setNotice('off');
    },
    onSettled: refresh,
  });

  if (session.isPending) return <Loading />;
  if (session.isError) return <ErrorMessage error={session.error} />;
  const on = session.data?.user.twoFactorEnabled === true;
  const mutations = [enable, verify, renew, disable];
  const failed = mutations.find((mutation) => mutation.isError)?.error;
  /** Starts one change, and forgets the error of an earlier change. */
  const start = <T,>(mutate: (value: T) => void, value: T): void => {
    for (const mutation of mutations) mutation.reset();
    mutate(value);
  };

  return (
    <div className="grid gap-4">
      {notice !== null && (
        <Alert role="status">
          <AlertDescription>
            <p>{notice === 'on' ? t('security.turnedOn') : t('security.turnedOff')}</p>
          </AlertDescription>
        </Alert>
      )}
      <p className="text-sm text-muted-foreground" data-two-factor={on ? 'on' : 'off'}>
        {on ? t('security.twoFactorOn') : t('security.twoFactorOff')}
      </p>
      {failed !== undefined && failed !== null && <TwoFactorError error={failed} />}
      {codes !== null && <BackupCodes codes={codes} />}
      {on ? (
        <div className="flex flex-wrap gap-6">
          <PasswordForm id="renew-password" label={t('security.renewCodes')} pending={renew.isPending} onSubmit={(p) => start(renew.mutate, p)} />
          <PasswordForm id="disable-password" label={t('security.turnOff')} pending={disable.isPending} onSubmit={(p) => start(disable.mutate, p)} />
        </div>
      ) : setup === null ? (
        <PasswordForm id="enable-password" label={t('security.turnOn')} pending={enable.isPending} onSubmit={(p) => start(enable.mutate, p)} />
      ) : (
        <div className="grid gap-4">
          <p className="text-sm">{t('security.scan')}</p>
          <QrCode text={setup.totpURI} />
          <dl className="grid gap-1 text-sm">
            <dt className="text-muted-foreground">{t('security.key')}</dt>
            <dd className="font-mono break-all" data-totp-key="">
              {new URL(setup.totpURI).searchParams.get('secret')}
            </dd>
          </dl>
          <BackupCodes codes={setup.backupCodes} />
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              start(() => verify.mutate(), undefined);
            }}
          >
            <div className="grid gap-2">
              <Label htmlFor="totp-code">{t('security.code')}</Label>
              <Input
                id="totp-code"
                autoComplete="one-time-code"
                inputMode="numeric"
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={verify.isPending}>
              {verify.isPending ? t('security.pending') : t('security.confirmCode')}
            </Button>
          </form>
        </div>
      )}
    </div>
  );
}

/** The sections of My account for passkeys and two-factor sign-in (milestone 5). */
export function SignInMethods() {
  return (
    <>
      <section aria-labelledby="account-passkeys">
        <SectionTitle id="account-passkeys">{t('security.passkeys')}</SectionTitle>
        <p className="mb-3 text-sm text-muted-foreground">{t('security.passkeysIntro')}</p>
        <Passkeys />
      </section>
      <section aria-labelledby="account-two-factor">
        <SectionTitle id="account-two-factor">{t('security.twoFactor')}</SectionTitle>
        <TwoFactor />
      </section>
    </>
  );
}
