import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { DuckDBInstance } from '@duckdb/node-api';

const defaultDatabasePath = path.resolve('data/dumroo-sanitized.duckdb');

const sql = `
WITH first_metformin AS (
  SELECT
    PATIENT,
    MIN(CAST(START AS DATE)) AS first_date
  FROM medications
  WHERE lower(DESCRIPTION) LIKE '%metformin%'
  GROUP BY PATIENT
),
eligible AS (
  SELECT fm.PATIENT, fm.first_date
  FROM first_metformin fm
  JOIN patients p ON p.Id = fm.PATIENT
  WHERE
    date_diff('year', p.BIRTHDATE, fm.first_date)
    - CASE
        WHEN strftime(p.BIRTHDATE, '%m-%d')
           > strftime(fm.first_date, '%m-%d')
        THEN 1 ELSE 0
      END >= 18
    AND EXISTS (
      SELECT 1
      FROM conditions c
      WHERE c.PATIENT = fm.PATIENT
        AND c.CODE = 44054006
    )
),
audit AS (
  SELECT
    e.PATIENT,
    EXISTS (
      SELECT 1
      FROM observations o
      WHERE o.PATIENT = e.PATIENT
        AND o.CODE = '4548-4'
        AND trim(o.UNITS) = '%'
        AND CAST(o.DATE AS DATE) > e.first_date
        AND TRY_CAST(trim(o.VALUE) AS DOUBLE) > 5.7
    ) AS qualifies
  FROM eligible e
)
SELECT
  (SELECT COUNT(*) FROM eligible) AS eligible_patients,
  COUNT(*) FILTER (WHERE qualifies) AS qualifying_patients,
  COUNT(DISTINCT PATIENT) FILTER (WHERE qualifies)
    AS distinct_qualifying_patients,
  COUNT(*) FILTER (WHERE NOT qualifies) AS nonqualifying_patients
FROM audit;
`;

export async function validateResearchDatabase(databasePath, { expectedCounts = null } = {}) {
  let instance;
  let connection;
  let reader;
  let values;
  let valid = false;
  try {
    instance = await DuckDBInstance.create(databasePath, { access_mode: 'READ_ONLY' });
    connection = await instance.connect();
    reader = await connection.runAndReadAll(sql);
    const rows = reader.getRows();
    if (rows.length !== 1 || rows[0].length !== 4) throw new Error('Invalid result shape');
    values = rows[0].map(Number);
    if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) {
      throw new Error('Invalid aggregate count');
    }
    const [eligible, qualifying, distinctQualifying, nonqualifying] = values;
    valid = qualifying === distinctQualifying
      && eligible === qualifying + nonqualifying
      && (expectedCounts === null
        || expectedCounts.every((expected, index) => values[index] === expected));
  } catch {
    throw new Error('Research-query validation failed; database diagnostics were withheld.');
  } finally {
    let cleanupFailed = false;
    for (const cleanup of [
      () => reader?.closeSync(),
      () => connection?.closeSync(),
      () => instance?.closeSync(),
    ]) {
      try {
        cleanup();
      } catch {
        cleanupFailed = true;
      }
    }
    if (cleanupFailed) throw new Error('Research-query validation cleanup failed.');
  }
  return { valid, values };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node src/validate-research-query.mjs [sanitized-database-path]');
    return;
  }
  if (args.length > 1) {
    console.error('Usage: node src/validate-research-query.mjs [sanitized-database-path]');
    process.exitCode = 1;
    return;
  }
  const databasePath = path.resolve(args[0] ?? defaultDatabasePath);
  // Preserve the known-project regression check for the default path. An explicit
  // path uses data-independent reconciliation checks for arbitrary datasets.
  const expectedCounts = args.length === 0 ? [215, 66, 66, 149] : null;
  try {
    const { valid, values } = await validateResearchDatabase(databasePath, { expectedCounts });
    const names = [
      'eligible_patients',
      'qualifying_patients',
      'distinct_qualifying_patients',
      'nonqualifying_patients',
    ];
    console.log('Independent validation:');
    console.table([Object.fromEntries(names.map((name, index) => [name, values[index]]))]);
    console.log(valid
      ? 'PASS: aggregate counts reconcile and qualifying patients are distinct.'
      : 'VALIDATION FAILED: aggregate counts did not reconcile.');
    if (!valid) process.exitCode = 1;
  } catch {
    console.error('Validation failed; database diagnostics were withheld.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
