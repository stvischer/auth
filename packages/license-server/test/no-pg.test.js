// Spec: license-server-storage, "Datenbank-Client nur bei Bedarf geladen". Runs the package in a
// child process in which `pg` cannot be resolved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const hook = pathToFileURL(path.join(here, 'fixtures/hide-pg.mjs')).href;
const entry = pathToFileURL(path.join(here, '../src/index.js')).href;

const script = `
  const ls = await import(${JSON.stringify(entry)});
  const out = {};
  const db = await ls.createDatabase('sqlite::memory:');
  out.migrated = await ls.migrate(db);
  await db.close();
  try {
    await ls.createDatabase('postgres://license:pw@127.0.0.1:1/license');
    out.postgres = 'connected?!';
  } catch (error) {
    out.postgres = error.message;
  }
  console.log(JSON.stringify(out));
`;

test(
  'without pg the package imports and runs on SQLite, and postgres:// names the missing package',
  { skip: !module.registerHooks && 'needs module.registerHooks' },
  async () => {
    const { stdout } = await run(process.execPath, ['--no-warnings', '--import', hook, '--input-type=module', '-e', script]);
    const out = JSON.parse(stdout);
    assert.deepEqual(out.migrated, [1, 2, 3]);
    assert.match(out.postgres, /needs the "pg" package.*npm install pg/);
  },
);
