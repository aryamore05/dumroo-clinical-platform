
import { DuckDBInstance } from '@duckdb/node-api';

const db = await DuckDBInstance.create('data/dumroo-sanitized.duckdb');
const connection = await db.connect();

const checks = [
  {
    label: 'Target type 2 diabetes diagnosis',
    sql: `SELECT CODE, DESCRIPTION, COUNT(*) AS row_count
          FROM conditions
          WHERE CODE = 44054006
          GROUP BY CODE, DESCRIPTION
          ORDER BY row_count DESC`,
  },
  {
    label: 'Medication descriptions containing metformin',
    sql: `SELECT DESCRIPTION, CODE, COUNT(*) AS row_count
          FROM medications
          WHERE lower(DESCRIPTION) LIKE '%metformin%'
          GROUP BY DESCRIPTION, CODE
          ORDER BY row_count DESC
          LIMIT 20`,
  },
  {
    label: 'HbA1c observations with the target LOINC code',
    sql: `SELECT CODE, DESCRIPTION, UNITS, COUNT(*) AS row_count
          FROM observations
          WHERE CODE = '4548-4'
          GROUP BY CODE, DESCRIPTION, UNITS
          ORDER BY row_count DESC`,
  },
];

try {
  for (const check of checks) {
    console.log(`\n${check.label}`);
    const result = await connection.runAndReadAll(check.sql);
    console.table(
      result.getRows().map((row) =>
        Object.fromEntries(
          result.columnNames().map((name, i) => [name, row[i]]),
        ),
      ),
    );
  }
} catch (error) {
  console.error('Research-value inspection failed. Database diagnostics are withheld.');
  process.exitCode = 1;
} finally {
  connection.closeSync();
  db.closeSync();
}
