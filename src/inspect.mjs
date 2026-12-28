import { stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const expectedFiles = [
  'patients.csv',
  'conditions.csv',
  'medications.csv',
  'observations.csv',
];
const dataDirectory = path.resolve(
  process.argv[2] ?? 'data/coherent-clinical-data-csv',
);
const report = {
  dataDirectory,
  files: [],
  errors: [],
};

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`;
}

function quoteSqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function numeric(value) {
  return Number(value ?? 0);
}

function normalizedKeyExpression(column) {
  return `NULLIF(trim(CAST(${quoteIdentifier(column)} AS VARCHAR)), '')`;
}

function safeError(error) {
  // DuckDB parser errors can include source record text. Never emit error.message.
  return error?.name || 'InspectionError';
}

async function main() {
  let duckdb;
  try {
    duckdb = await import('@duckdb/node-api');
  } catch {
    console.error(
      'Inspection unavailable: @duckdb/node-api is not installed. No dataset rows were read. Install dependencies when network access is available, then rerun this command.',
    );
    process.exitCode = 1;
    return;
  }

  const instance = await duckdb.DuckDBInstance.create(':memory:');
  const connection = await instance.connect();

  try {
    const patientFilePath = path.join(dataDirectory, 'patients.csv');
    let patientViewReady = false;

    for (const fileName of expectedFiles) {
      const filePath = path.join(dataDirectory, fileName);
      let fileSizeBytes;
      try {
        fileSizeBytes = (await stat(filePath)).size;
      } catch {
        report.errors.push({
          file: fileName,
          error: 'File is missing or inaccessible; no rows were inspected.',
        });
        continue;
      }

      const fileReport = { file: fileName, fileSizeBytes };
      report.files.push(fileReport);
      const csvPath = quoteSqlString(filePath);

      try {
        // Strict parsing: DuckDB must fail on malformed records instead of skipping them.
        // sample_size=-1 makes type inference inspect all rows; query results remain aggregates.
        const rawView = fileName === 'patients.csv' ? 'raw_patients' : 'raw_current';
        const typedView = 'typed_current';
        await connection.run(`
          CREATE OR REPLACE TEMP VIEW ${rawView} AS
          SELECT * FROM read_csv_auto(
            ${csvPath},
            all_varchar = true,
            sample_size = -1,
            ignore_errors = false
          )
        `);
        await connection.run(`
          CREATE OR REPLACE TEMP VIEW ${typedView} AS
          SELECT * FROM read_csv_auto(
            ${csvPath},
            sample_size = -1,
            ignore_errors = false
          )
        `);
        if (fileName === 'patients.csv') patientViewReady = true;

        const schemaRows = await connection.runAndReadAll(
          `DESCRIBE SELECT * FROM ${typedView}`,
        );
        const columns = schemaRows.getRows().map((row) => ({
          name: String(row[0]),
          inferredType: String(row[1]),
        }));
        fileReport.columns = columns;

        const missingExprs = columns.map((column, index) => {
          const col = quoteIdentifier(column.name);
          return `COUNT(*) FILTER (WHERE ${col} IS NULL OR trim(CAST(${col} AS VARCHAR)) = '') AS c${index}`;
        });
        const countRows = await connection.runAndReadAll(
          `SELECT COUNT(*) AS row_count${missingExprs.length ? `, ${missingExprs.join(', ')}` : ''} FROM ${rawView}`,
        );
        const counts = countRows.getRows()[0] ?? [];
        fileReport.rowCount = numeric(counts[0]);
        fileReport.missingValues = Object.fromEntries(
          columns.map((column, index) => [column.name, numeric(counts[index + 1])]),
        );

        // Exact duplicate-row excess count. If DuckDB cannot complete this aggregate,
        // report it as unavailable rather than silently substituting an estimate.
        try {
          const structFields = columns.map(
            (column, index) => `c${index} := ${quoteIdentifier(column.name)}`,
          );
          const duplicateRows = await connection.runAndReadAll(`
            SELECT COUNT(*) - COUNT(DISTINCT struct_pack(${structFields.join(', ')}))
            FROM ${rawView}
          `);
          fileReport.duplicateRowExcess = numeric(duplicateRows.getRows()[0]?.[0]);
          fileReport.duplicateCountMethod = 'exact full-row comparison';
        } catch (error) {
          fileReport.duplicateRowExcess = null;
          fileReport.duplicateCountStatus = `unavailable (${safeError(error)}); no estimate substituted`;
        }

        const dateColumns = columns.filter((column) =>
          /date|time|birth|start|stop|death/i.test(column.name)
          || /^(DATE|TIMESTAMP|TIMESTAMP WITH TIME ZONE)/i.test(column.inferredType),
        );
        fileReport.dateTimestampFormats = {};
        for (const column of dateColumns) {
          const col = quoteIdentifier(column.name);
          const formatCounts = await connection.runAndReadAll(`
            SELECT
              COUNT(*) FILTER (WHERE ${col} IS NULL OR trim(CAST(${col} AS VARCHAR)) = '') AS blank,
              COUNT(*) FILTER (WHERE regexp_matches(CAST(${col} AS VARCHAR), '^\\d{4}-\\d{2}-\\d{2}$')) AS iso_date,
              COUNT(*) FILTER (WHERE regexp_matches(CAST(${col} AS VARCHAR), '^\\d{1,2}/\\d{1,2}/\\d{4}$')) AS slash_date,
              COUNT(*) FILTER (WHERE regexp_matches(CAST(${col} AS VARCHAR), '^\\d{4}-\\d{2}-\\d{2}[ T]\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:?\\d{2})?$')) AS iso_timestamp,
              COUNT(*) FILTER (WHERE regexp_matches(CAST(${col} AS VARCHAR), '^\\d{1,2}/\\d{1,2}/\\d{4}[ T]\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?$')) AS slash_timestamp,
              COUNT(*) FILTER (WHERE ${col} IS NOT NULL AND trim(CAST(${col} AS VARCHAR)) <> '' AND NOT (
                regexp_matches(CAST(${col} AS VARCHAR), '^\\d{4}-\\d{2}-\\d{2}$') OR
                regexp_matches(CAST(${col} AS VARCHAR), '^\\d{1,2}/\\d{1,2}/\\d{4}$') OR
                regexp_matches(CAST(${col} AS VARCHAR), '^\\d{4}-\\d{2}-\\d{2}[ T]\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:?\\d{2})?$') OR
                regexp_matches(CAST(${col} AS VARCHAR), '^\\d{1,2}/\\d{1,2}/\\d{4}[ T]\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?$')
              )) AS other_or_unclassified
            FROM ${rawView}
          `);
          const row = formatCounts.getRows()[0] ?? [];
          fileReport.dateTimestampFormats[column.name] = {
            blank: numeric(row[0]),
            'YYYY-MM-DD': numeric(row[1]),
            'M/D/YYYY or MM/DD/YYYY': numeric(row[2]),
            'ISO timestamp': numeric(row[3]),
            'slash-form timestamp': numeric(row[4]),
            otherOrUnclassified: numeric(row[5]),
          };
        }

        const keyColumn = fileName === 'patients.csv' ? 'Id' : 'PATIENT';
        const matchingColumn = columns.find(
          (column) => column.name.toLowerCase() === keyColumn.toLowerCase(),
        );
        if (!matchingColumn) {
          fileReport.patientKeyIntegrity = {
            status: 'not checked; expected key column is absent',
            expectedColumn: keyColumn,
          };
        } else {
          const keyExpr = normalizedKeyExpression(matchingColumn.name);
          const keySummary = await connection.runAndReadAll(`
            SELECT
              COUNT(*) FILTER (WHERE ${keyExpr} IS NULL) AS missing_key_rows,
              COUNT(*) FILTER (WHERE ${keyExpr} IS NOT NULL) - COUNT(DISTINCT ${keyExpr}) AS duplicate_key_excess
            FROM ${rawView}
          `);
          const keyRow = keySummary.getRows()[0] ?? [];
          fileReport.patientKeyIntegrity = {
            missingOrBlankKeyRows: numeric(keyRow[0]),
            duplicateKeyExcessRows: numeric(keyRow[1]),
          };

          if (fileName !== 'patients.csv' && patientViewReady) {
            const patientColumns = await connection.runAndReadAll(
              'DESCRIBE SELECT * FROM raw_patients',
            );
            const patientIdName = patientColumns.getRows()
              .map((row) => String(row[0]))
              .find((name) => name.toLowerCase() === 'id');
            if (patientIdName) {
              const childKey = normalizedKeyExpression(matchingColumn.name);
              const orphanSummary = await connection.runAndReadAll(`
                SELECT COUNT(*) FILTER (
                  WHERE ${childKey} IS NOT NULL
                    AND NOT EXISTS (
                      SELECT 1 FROM raw_patients p
                      WHERE NULLIF(trim(CAST(p.${quoteIdentifier(patientIdName)} AS VARCHAR)), '') = ${childKey}
                    )
                )
                FROM ${rawView}
              `);
              fileReport.patientKeyIntegrity.orphanPatientKeyRows = numeric(
                orphanSummary.getRows()[0]?.[0],
              );
            } else {
              fileReport.patientKeyIntegrity.orphanPatientKeyRows = null;
              fileReport.patientKeyIntegrity.orphanCheckStatus =
                'not checked; patients.csv has no Id column';
            }
          }
        }
      } catch (error) {
        fileReport.status = 'inspection failed';
        fileReport.error = `Strict CSV/schema query failed (${safeError(error)}). Rows were not intentionally skipped; error details are suppressed to protect source data.`;
        report.errors.push({ file: fileName, error: fileReport.error });
      }
    }

    console.log(JSON.stringify(report, null, 2));
    if (report.errors.length > 0) process.exitCode = 1;
  } finally {
    connection.closeSync();
  }
}

await main();
