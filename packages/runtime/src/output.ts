import type { OutputLine } from '@zelkovajs/store';

export type { OutputLine };

export const standardOutput: OutputLine = (line) => {
  process.stdout.write(`${line}\n`);
};

/** Writes an operational message as one JSON line. Put only safe metadata in `fields`. */
export function writeLine(out: OutputLine, level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}): void {
  out(JSON.stringify({ level, module: 'runtime', msg, ...fields }));
}
