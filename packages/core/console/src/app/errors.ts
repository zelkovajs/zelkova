import { ApiError } from './api.js';
import { t } from './messages.js';

/** Returns true if the error is a `401` of the `/v1` API. The console then goes to sign-in. */
export function isUnauthenticated(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401 && (error.path === '/v1' || error.path.startsWith('/v1/'));
}

/** The names of the missing permissions in `details.missing` of a `403`. */
export function missingPermissions(error: ApiError): string[] {
  const missing = error.details?.['missing'];
  return Array.isArray(missing) ? missing.filter((item): item is string => typeof item === 'string') : [];
}

/** The issues in `details.issues` of an `invalid_input` error, as lines of text. */
export function inputIssues(error: ApiError): string[] {
  const issues = error.details?.['issues'];
  if (!Array.isArray(issues)) return [];
  return issues.flatMap((issue: unknown) => {
    if (typeof issue !== 'object' || issue === null) return [];
    const { path, message } = issue as { path?: unknown; message?: unknown };
    if (typeof message !== 'string') return [];
    const where = Array.isArray(path) && path.length > 0 ? `${path.map(String).join('.')}: ` : '';
    return [`${where}${message}`];
  });
}

/**
 * The text that the console shows for an error. It follows SPECS.md, section "Console",
 * part "5. Errors and edge cases". The text never holds HTML: React shows it as text.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof ApiError)) return t('error.unknown');
  if (error.status === 0) return t('error.network');
  if (error.status === 403) {
    const missing = missingPermissions(error);
    return missing.length > 0 ? t('error.forbidden', { missing: missing.join(', ') }) : t('error.forbiddenNoName');
  }
  if (error.status === 404) return t('error.notFound');
  if (error.status === 429) return t('error.rateLimited');
  if (error.status >= 500) {
    return error.requestId !== undefined ? t('error.server', { requestId: error.requestId }) : t('error.serverNoId');
  }
  if (error.status === 400) return error.message || t('error.invalid');
  return error.message || t('error.unknown');
}
