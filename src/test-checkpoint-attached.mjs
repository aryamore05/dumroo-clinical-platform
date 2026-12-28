
import { DuckDBInstance } from '@duckdb/node-api';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const dir = await mkdtemp(path.join(os.tmpdir(), 'dumroo-attach-test-'));
const source = path.join(dir, 'source.duckdb');
const output = path.join(dir, 'output.duckdb');
let db;
let c;

try {
  db = await DuckDBInstance.create(source);
  c = await db.connect();
  await c.run('CREATE TABLE source_test (value INTEGER)');
  await c.run('INSERT INTO source_test VALUES (7)');
  c.closeSync();
  c = undefined;
  db.closeSync();
  db = undefined;

  db = await DuckDBInstance.create(output);
  c = await db.connect();

  const escapedSource = source.replaceAll('\\', '/').replaceAll("'", "''");
  await c.run(`ATTACH '${escapedSource}' AS raw_source (READ_ONLY)`);
  await c.run('CREATE TABLE output_test (value INTEGER)');
  await c.run('INSERT INTO output_test VALUES (42)');
  await c.run('CHECKPOINT');
  await c.run('DETACH raw_source');

  c.closeSync();
  c = undefined;
  db.closeSync();
  db = undefined;

  db = await DuckDBInstance.create(output);
  c = await db.connect();
  const result = await c.runAndReadAll('SELECT value FROM output_test');
  const rows = result.getRows();

  if (rows.length !== 1 || Number(rows[0][0]) !== 42) {
    throw new Error('Expected output row was not preserved');
  }

  console.log('PASS: CHECKPOINT succeeded with a read-only database attached');
  console.log('PASS: Output survived close and reopen');
} catch (error) {
  console.error('FAIL:', error.message);
  process.exitCode = 1;
} finally {
  try { c?.closeSync(); } catch {}
  try { db?.closeSync(); } catch {}
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    console.error('WARNING: Temporary test directory could not be removed');
  }
}
