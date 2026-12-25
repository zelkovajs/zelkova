import { Link } from '@tanstack/react-router';
import { ExternalLinkIcon } from 'lucide-react';
import { useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';

import type { AccountFactors } from '../../../src/contracts/views.js';
import { ApiError } from './api.js';
import type { Me, RunStatus, RunView } from './api.js';
import { describeError, inputIssues } from './errors.js';
import { formatTime, formatValue } from './format.js';
import { cn } from './lib/utils.js';
import { t } from './messages.js';
import type { MessageKey } from './messages.js';
import { Alert, AlertDescription } from './ui/alert.js';
import { Badge } from './ui/badge.js';
import { Button } from './ui/button.js';
import { Input } from './ui/input.js';
import { Label } from './ui/label.js';
import type { badgeVariants } from './ui/badge.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table.js';

// This file composes the shadcn/ui components in `ui/` into the parts that the pages
// share. It holds no component of its own that shadcn/ui replaces.

/** A message in a destructive shadcn/ui alert. Each string shows as text. */
export function ErrorAlert({ children }: { children: ReactNode }) {
  return (
    <Alert variant="destructive" className="my-4">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

/** An error as a message. React shows each string as text, so no HTML from the API can run. */
export function ErrorMessage({ error }: { error: unknown }) {
  const issues = error instanceof ApiError && error.status === 400 ? inputIssues(error) : [];
  return (
    <ErrorAlert>
      <p>{describeError(error)}</p>
      {issues.length > 0 && (
        <ul className="list-disc pl-5">
          {issues.map((issue, index) => (
            <li key={index}>{issue}</li>
          ))}
        </ul>
      )}
    </ErrorAlert>
  );
}

export function Loading() {
  return <p className="text-muted-foreground">{t('app.loading')}</p>;
}

/** A page heading of level 1. */
export function PageTitle({ children }: { children: ReactNode }) {
  return <h1 className="mb-4 text-2xl font-semibold tracking-tight">{children}</h1>;
}

const SECTION_TITLE_SIZES = { 2: 'text-lg', 3: 'text-base', 4: 'text-sm' } as const;

/** A section heading of level 2, or of level 3 or 4 for a section inside a section. */
export function SectionTitle({ id, level = 2, children }: { id?: string; level?: 2 | 3 | 4; children: ReactNode }) {
  const Heading = `h${level}` as const;
  return (
    <Heading id={id} className={`mt-6 mb-3 font-semibold ${SECTION_TITLE_SIZES[level]}`}>
      {children}
    </Heading>
  );
}

/**
 * One link of `console.links`. It is a plain `a`, not the router `Link`: the page of a link is
 * not a console page, so the browser loads it in full. An `https` link has the mark of a different site.
 */
export function AppLink({ link, className, ...props }: { link: Me['console']['links'][number] } & Omit<ComponentProps<'a'>, 'href' | 'children'>) {
  return (
    <a href={link.href} className={cn('inline-flex items-center gap-1', className)} {...props}>
      {link.label}
      {link.href.startsWith('https:') && (
        <>
          <ExternalLinkIcon aria-hidden="true" className="size-4" />
          <span className="sr-only">{t('landing.otherSite')}</span>
        </>
      )}
    </a>
  );
}

export function statusLabel(status: RunStatus): string {
  return t(`status.${status}` as MessageKey);
}

export type BadgeVariant = NonNullable<Parameters<typeof badgeVariants>[0]>['variant'];

const STATUS_VARIANTS: Record<RunStatus, BadgeVariant> = {
  queued: 'outline',
  running: 'secondary',
  waiting: 'secondary',
  succeeded: 'default',
  failed: 'destructive',
  cancelled: 'outline',
};

/**
 * The badge changes its variant when the status changes. The shared badge fades its
 * text colour, but not its background. During the fade the text can have low
 * contrast, so this badge keeps only the transition of the focus ring.
 */
export function StatusBadge({ status }: { status: RunStatus }) {
  return (
    <Badge variant={STATUS_VARIANTS[status]} data-run-status={status} className="transition-[box-shadow]">
      {statusLabel(status)}
    </Badge>
  );
}

/**
 * A value of the API as text: a string as it is, and each other value as formatted
 * JSON. The `<pre>` element holds a text node. A link or a script in the value stays text.
 */
export function ValueText({ value, label }: { value: unknown; label: string }) {
  return (
    <pre
      className="overflow-x-auto rounded-md border bg-muted p-3 font-mono text-sm break-words whitespace-pre-wrap"
      aria-label={label}
    >
      {formatValue(value)}
    </pre>
  );
}

/**
 * A table of runs. With `accountName`, the table also shows the account that started each
 * run and the trigger. Only the lists for `zelkova:runs-all` give the account of a run.
 */
export function RunTable({ runs, accountName }: { runs: readonly RunView[]; accountName?: (id: string) => string }) {
  return (
    <Table className="mb-4">
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('runs.column.run')}</TableHead>
          <TableHead scope="col">{t('runs.column.workflow')}</TableHead>
          {accountName !== undefined && (
            <>
              <TableHead scope="col">{t('runs.column.account')}</TableHead>
              <TableHead scope="col">{t('runs.column.trigger')}</TableHead>
            </>
          )}
          <TableHead scope="col">{t('runs.column.status')}</TableHead>
          <TableHead scope="col">{t('runs.column.created')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((run) => (
          <TableRow key={run.id}>
            <TableCell>
              <Link to="/runs/$id" params={{ id: run.id }} className="font-mono underline-offset-4 hover:underline">
                {run.id}
              </Link>
            </TableCell>
            <TableCell>{run.workflow}</TableCell>
            {accountName !== undefined && (
              <>
                <TableCell>{run.accountId === undefined ? '' : accountName(run.accountId)}</TableCell>
                <TableCell>{run.trigger}</TableCell>
              </>
            )}
            <TableCell>
              <StatusBadge status={run.status} />
            </TableCell>
            <TableCell>{formatTime(run.createdAt)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * The second factors of a person: "Passkey (2)", "Authenticator app", both, or "None".
 * When the factor rule applies to a person with none, a badge states that the person
 * must enroll at the next sign-in. The Administrators page and the People page show it.
 */
export function FactorsCell({ factors }: { factors: AccountFactors | null }) {
  if (factors === null) return <TableCell />;
  const names = [
    ...(factors.passkeys > 0 ? [t('factors.passkeys', { count: factors.passkeys })] : []),
    ...(factors.totp ? [t('factors.totp')] : []),
  ];
  return (
    <TableCell data-factors={names.length === 0 ? (factors.required ? 'missing' : 'none') : 'present'}>
      {names.length > 0 ? (
        names.join(', ')
      ) : factors.required ? (
        <Badge variant="destructive">
          {t('factors.none')}: {t('factors.required')}
        </Badge>
      ) : (
        t('factors.none')
      )}
    </TableCell>
  );
}

/**
 * A read-only value with a copy button. Give `copyLabel` when the dialog has more than
 * one copy button, so that each button has its own name.
 */
export function CopyField({
  id,
  label,
  value,
  failedText,
  copyLabel,
}: {
  id: string;
  label: string;
  value: string;
  failedText: string;
  copyLabel?: string;
}) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyValue = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  };
  return (
    <div className="grid gap-1">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex gap-2">
        <Input id={id} readOnly value={value} className="font-mono" onFocus={(event) => event.currentTarget.select()} />
        <Button type="button" variant="outline" aria-label={copyLabel} onClick={() => void copyValue()}>
          {copy === 'copied' ? t('people.copied') : t('people.copy')}
        </Button>
      </div>
      {copy === 'failed' && <p className="text-sm text-destructive">{failedText}</p>}
    </div>
  );
}
