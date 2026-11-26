/** Writes one line to standard output. Tests replace it to read the lines. */
export type OutputLine = (line: string) => void;

export const standardOutput: OutputLine = (line) => {
  process.stdout.write(`${line}\n`);
};

/** Writes an operational message as one JSON line. Put only safe metadata in `fields`. */
export function writeLine(out: OutputLine, level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}): void {
  out(JSON.stringify({ level, module: 'logger', msg, ...fields }));
}
