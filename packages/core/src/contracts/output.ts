/** Writes one line to standard output. Tests replace it to read the lines. */
export type OutputLine = (line: string) => void;

/** The level of an operational message. */
export type OutputLevel = 'info' | 'warn' | 'error';

export const standardOutput: OutputLine = (line) => {
  process.stdout.write(`${line}\n`);
};

/**
 * Writes an operational message as one JSON line. `module` names the package that writes the line.
 * Put only safe metadata in `fields`. A field in `fields` replaces a key of the same name.
 */
export function writeLine(
  out: OutputLine,
  module: string,
  level: OutputLevel,
  msg: string,
  fields: Record<string, unknown> = {},
): void {
  out(JSON.stringify({ level, module, msg, ...fields }));
}
