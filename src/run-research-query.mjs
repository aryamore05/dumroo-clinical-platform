
import { DuckDBInstance } from '@duckdb/node-api';
import { RESEARCH_SUMMARY_SQL } from './research-query.mjs';

const db = await DuckDBInstance.create('data/dumroo-sanitized.duckdb');
const connection = await db.connect();

try {
  const result = await connection.runAndReadAll(RESEARCH_SUMMARY_SQL);
  try {
    const rows = result.getRows();
    const names = result.columnNames();

    console.log('Research query result:');
    console.table(
      rows.map((row) =>
        Object.fromEntries(names.map((name, i) => [name, row[i]])),
      ),
    );
    console.log(
      'The qualifying patient count is an aggregate from the sanitized database.',
    );
  } finally {
    result.closeSync();
  }
} catch (error) {
  console.error('Research query failed. DuckDB details are withheld.');
  process.exitCode = 1;
} finally {
  connection.closeSync();
  db.closeSync();
}
