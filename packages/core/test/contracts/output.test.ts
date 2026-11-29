import { describe, expect, it } from 'vitest';

import { writeLine } from '../../src/contracts/output.js';

describe('writeLine', () => {
  it('writes the level, the module, the message and the fields as one JSON line', () => {
    const lines: string[] = [];
    writeLine((line) => lines.push(line), 'store', 'warn', 'A message.', { id: 7 });
    expect(lines).toEqual(['{"level":"warn","module":"store","msg":"A message.","id":7}']);
  });

  it('lets a field replace the module name', () => {
    const lines: string[] = [];
    writeLine((line) => lines.push(line), 'app', 'error', 'A module failed to stop.', { module: 'store' });
    expect(lines).toEqual(['{"level":"error","module":"store","msg":"A module failed to stop."}']);
  });
});
