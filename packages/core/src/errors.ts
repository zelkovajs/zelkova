import { toZelkovaError } from './contracts/index.js';

/** The exit code of a `zelkova` command: 0 for success, 1 for a failure while it runs, 2 for an invalid configuration or application. */
export type ExitCode = 0 | 1 | 2;

/** The meaning of each exit code. The CLI reference of the website shows this table. */
export const EXIT_CODES: Readonly<Record<ExitCode, string>> = {
  0: 'The command succeeded.',
  1: 'The command failed while it ran.',
  2: 'The command line, the configuration or the application is not valid.',
};

/**
 * The error that stops startup. `step` is the startup step of SPECS.md, section
 * "Application, configuration, and command line", part "4. Behavior". Steps 1 to 3
 * give the exit code 2. Each later step gives the exit code 1.
 */
export class StartupError extends Error {
  readonly step: number;
  readonly exitCode: ExitCode;
  /** Each problem that the step found. Startup reports all of them together. */
  readonly problems: readonly string[];

  constructor(step: number, problems: readonly string[], options?: { cause?: unknown; exitCode?: ExitCode }) {
    const exitCode = options?.exitCode ?? (step <= 3 ? 2 : 1);
    super(
      problems.length === 1
        ? `Startup stopped at step ${step}: ${problems[0]}`
        : `Startup stopped at step ${step} with ${problems.length} problems:\n- ${problems.join('\n- ')}`,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.step = step;
    this.exitCode = exitCode;
    this.problems = [...problems];
  }
}

StartupError.prototype.name = 'StartupError';

/** The error of a shutdown that took longer than `app.shutdownTimeout`. The process then exits with the code 1. */
export class ShutdownError extends Error {
  readonly exitCode: ExitCode = 1;
}

ShutdownError.prototype.name = 'ShutdownError';

/** The problems of an error that a module check threw, from `details.problems`, or its message. */
export function problemsOf(error: unknown): string[] {
  const zelkova = toZelkovaError(error);
  const listed = (zelkova.details as { problems?: unknown } | undefined)?.problems;
  if (Array.isArray(listed) && listed.every((p) => typeof p === 'string')) return listed;
  return [error instanceof Error ? error.message : String(error)];
}

/** The exit code for an error that a command did not catch. */
export function exitCodeOf(error: unknown): ExitCode {
  // The application can load its own copy of this package, so the check reads the field, not the class.
  const code = (error as { exitCode?: unknown } | null)?.exitCode;
  return code === 0 || code === 1 || code === 2 ? code : 1;
}
