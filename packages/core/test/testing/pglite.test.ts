import { PGlite } from '@electric-sql/pglite';
import { expect, it, vi } from 'vitest';

import { createTestingModule } from '../../src/testing/index.js';
import { newPglite } from '../../src/testing/pglite.js';

// Issue #943: each database after the first one starts from a copy of the first data directory.
it('gives a new, empty database on each call, also after an earlier one closes', async () => {
  const [first, second] = await Promise.all([newPglite(), newPglite()]);
  await first.exec('create table notes (body text)');
  await second.exec("create table notes (body text); insert into notes values ('second')");
  expect((await first.query('select * from notes')).rows).toEqual([]);
  await first.close();

  const third = await newPglite();
  expect((await third.query("select to_regclass('notes') as notes")).rows).toEqual([{ notes: null }]);
  expect((await second.query('select * from notes')).rows).toEqual([{ body: 'second' }]);
  await Promise.all([second.close(), third.close()]);
});

it('starts each later database from the copy, also in createTestingModule', async () => {
  await (await newPglite()).close();
  const create = vi.spyOn(PGlite, 'create');
  await (await newPglite()).close();
  const app = await createTestingModule({ workflows: [], tools: [] });
  await app.close();
  expect(create.mock.calls).toEqual([[{ loadDataDir: expect.any(Blob) }], [{ loadDataDir: expect.any(Blob) }]]);
  create.mockRestore();
});
