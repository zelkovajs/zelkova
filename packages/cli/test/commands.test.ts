import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { COMMANDS, COMMAND_VARIABLES, ENVIRONMENT_VARIABLES, USAGE, main } from '../src/index.js';

// The CLI reference of the website comes from `COMMANDS`, so the table must match the CLI.

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zelkova-commands-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('COMMANDS', () => {
  it.each(COMMANDS.map((c) => [c.name]))('zelkova knows the command %s', async (name) => {
    const errors: string[] = [];
    // An unknown option stops each command before it reads a file or opens a database.
    const code = await main([...name.split(' '), '--no-such-option'], {
      cwd: dir,
      env: {},
      print: () => {},
      printError: (line) => errors.push(line),
    });
    expect(code).toBe(2);
    expect(errors.join('\n')).not.toMatch(/does not know the command/);
  });

  it('describes each variable that a command reads', () => {
    const known = new Set([...ENVIRONMENT_VARIABLES.map((v) => v.variable), ...Object.keys(COMMAND_VARIABLES)]);
    const unknown = COMMANDS.flatMap((c) => c.variables).filter((v) => !known.has(v));
    expect(unknown).toEqual([]);
  });

  it('puts each command and each option in USAGE', () => {
    for (const command of COMMANDS) {
      expect(USAGE).toContain(`  ${command.name}`);
      for (const option of command.options) expect(USAGE).toContain(option.name);
    }
  });
});
