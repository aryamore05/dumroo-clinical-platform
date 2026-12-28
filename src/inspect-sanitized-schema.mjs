
import { DuckDBInstance } from '@duckdb/node-api';

const db = await DuckDBInstance.create('data/dumroo-sanitized.duckdb');
const connection = await db.connect();

try {
  for (const table of [
    'patients',
    'conditions',
    'medications',
    'observations',
  ]) {
    console.log(`\nTABLE: ${table}`);

    const result = await connection.runAndReadAll(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_name = '${table}'
       ORDER BY ordinal_position`,
    );

    console.table(
      result.getRows().map(([columnName, dataType]) => ({
        column_name: columnName,
        data_type: dataType,
      })),
    );
  }
} catch (error) {
  console.error('Schema inspection failed. Database diagnostics are withheld.');
  process.exitCode = 1;
} finally {
  connection.closeSync();
  db.closeSync();
}
