import { randomUUID } from 'node:crypto';
import { link, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { DuckDBInstance, DuckDBScalarFunction, VARCHAR } from '@duckdb/node-api';
import {
  NORMALIZATION_RULE_VERSION,
  extractGenericIngredients,
  medicationNormalizationProjection,
  observationUnitNormalizationProjection,
} from './normalization-rules.mjs';
import { PSEUDONYMIZED_DIRECT_IDENTIFIER_FIELDS } from './identifier-policy.mjs';

const requiredFiles = [
  ['patients.csv', 'patients'],
  ['conditions.csv', 'conditions'],
  ['medications.csv', 'medications'],
  ['observations.csv', 'observations'],
];

const dateFieldsByTable = {
  patients: ['BIRTHDATE', 'DEATHDATE'],
  conditions: ['START', 'STOP'],
  medications: ['START', 'STOP'],
  observations: ['DATE'],
};

const requiredColumnsByTable = {
  patients: ['Id', 'BIRTHDATE', 'DEATHDATE'],
  conditions: ['START', 'STOP', 'PATIENT', 'CODE', 'DESCRIPTION'],
  medications: ['START', 'STOP', 'PATIENT', 'CODE', 'DESCRIPTION'],
  observations: ['DATE', 'PATIENT', 'CODE', 'DESCRIPTION', 'VALUE', 'UNITS'],
};

// Defaults are project-relative. The final database stays under gitignored data/.
const defaultInputDirectory = 'data/coherent-clinical-data-csv';
const defaultDatabasePath = 'data/dumroo-clinical.duckdb';
const safeErrorCodes = new Set([
  'EACCES', 'EEXIST', 'EINVAL', 'EIO', 'EMFILE', 'ENFILE', 'ENOENT',
  'ENOSPC', 'ENOTDIR', 'EPERM', 'EXDEV',
]);

class IngestionError extends Error {}

function usage() {
  return [
    'Usage: node src/ingest.mjs [input-data-directory] [output-database-path]',
    `Defaults: input=${defaultInputDirectory}; output=${defaultDatabasePath}`,
    'The output database must not already exist; choose a new path to avoid overwriting data.',
  ].join('\n');
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`;
}

function quoteSqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function safeErrorType(error) {
  // DuckDB CSV errors can include source record text in their messages.
  return error?.name || 'IngestionError';
}

function safeErrorCode(error) {
  return safeErrorCodes.has(error?.code) ? ` (${error.code})` : '';
}

function safeFailureMessage(error, stage) {
  if (error instanceof IngestionError) return error.message;
  return `${stage} failed (${safeErrorType(error)}${safeErrorCode(error)}). Error text is withheld because DuckDB errors may include source row data.`;
}

async function runStatement(connection, sql) {
  const result = await connection.run(sql);
  result.closeSync();
}

async function readRows(connection, sql) {
  const reader = await connection.runAndReadAll(sql);
  try {
    return reader.getRows();
  } finally {
    reader.closeSync();
  }
}

function invalidDateCondition(columnName) {
  const column = quoteIdentifier(columnName);
  const trimmed = `trim(CAST(${column} AS VARCHAR))`;
  const prefix = `regexp_extract(${trimmed}, '^([0-9]{4}-[0-9]{2}-[0-9]{2})', 1)`;
  return `(${column} IS NOT NULL AND ${trimmed} <> '' AND TRY_CAST(${prefix} AS DATE) IS NULL)`;
}

async function countRelationRows(connection, relationName) {
  const rows = await readRows(connection, `SELECT COUNT(*) FROM ${relationName}`);
  return Number(rows[0]?.[0] ?? 0);
}

async function assertAuditReconciliation(entries, tableName) {
  const getOne = (reasonCode) => entries.find(
    (entry) => entry.table === tableName && entry.reasonCode === reasonCode,
  )?.count;
  const source = getOne('ROWS_SOURCE');
  const accepted = getOne('ROWS_ACCEPTED');
  const duplicates = getOne('EXACT_FULL_ROW_DUPLICATE_REMOVED');
  const rejected = entries
    .filter((entry) => entry.table === tableName && entry.status === 'rejected')
    .reduce((sum, entry) => sum + entry.count, 0);
  if (![source, accepted, duplicates].every(Number.isSafeInteger)
    || source !== accepted + duplicates + rejected) {
    throw new IngestionError(`Aggregate row accounting did not reconcile for ${tableName}.`);
  }
}

function addAuditEntry(entries, table, reasonCode, count, status, countNote) {
  entries.push({
    table,
    reasonCode,
    count: count === null ? null : Number(count),
    status,
    ...(countNote ? { countNote } : {}),
  });
}

async function countMissingValues(connection, tableName, columnName) {
  const column = quoteIdentifier(columnName);
  const rows = await readRows(connection, `
    SELECT COUNT(*) FILTER (
      WHERE ${column} IS NULL OR trim(CAST(${column} AS VARCHAR)) = ''
    )
    FROM ${quoteIdentifier(tableName)}
  `);
  return String(rows[0]?.[0] ?? 0);
}

async function countOrphanPatientKeys(connection, childTableName) {
  const child = quoteIdentifier(childTableName);
  const childKey = `CAST(c.${quoteIdentifier('PATIENT')} AS VARCHAR)`;
  const rows = await readRows(connection, `
    SELECT COUNT(*) FILTER (
      WHERE c.${quoteIdentifier('PATIENT')} IS NOT NULL
        AND trim(${childKey}) <> ''
        AND NOT EXISTS (
          SELECT 1 FROM ${quoteIdentifier('patients')} p
          WHERE CAST(p.${quoteIdentifier('Id')} AS VARCHAR) = ${childKey}
        )
    )
    FROM ${child} c
  `);
  return String(rows[0]?.[0] ?? 0);
}

async function writeAuditSidecar(outputPath, runId, runStatus, entries) {
  const auditPath = path.join(
    path.dirname(outputPath),
    `${path.basename(outputPath)}.audit.${runId}.json`,
  );
  const report = {
    schemaVersion: 1,
    runId,
    runStatus,
    normalizationRuleVersion: NORMALIZATION_RULE_VERSION,
    entries,
  };
  try {
    await writeFile(auditPath, `${JSON.stringify(report, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    });
  } catch (error) {
    throw new IngestionError(
      `Could not write the aggregate audit sidecar (${safeErrorType(error)}${safeErrorCode(error)}); no existing audit file was overwritten.`,
    );
  }
  return auditPath;
}

async function requireDirectory(directoryPath) {
  let info;
  try {
    info = await stat(directoryPath);
  } catch (error) {
    throw new IngestionError(
      `Input directory is missing or inaccessible${safeErrorCode(error)}.`,
    );
  }
  if (!info.isDirectory()) {
    throw new IngestionError('Input path is not a directory.');
  }
}

async function requireRegularFile(filePath, fileName) {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    throw new IngestionError(
      `Required input file is missing or inaccessible: ${fileName}${safeErrorCode(error)}.`,
    );
  }
  if (!info.isFile()) {
    throw new IngestionError(`Required input path is not a regular file: ${fileName}.`);
  }
}

async function validateOutputPath(outputPath, inputPaths) {
  const resolvedOutput = path.resolve(outputPath);
  const canonicalOutput = process.platform === 'win32'
    ? resolvedOutput.toLowerCase()
    : resolvedOutput;
  const sameAsInput = inputPaths.some((filePath) => {
    const canonicalInput = process.platform === 'win32'
      ? filePath.toLowerCase()
      : filePath;
    return canonicalInput === canonicalOutput;
  });
  if (sameAsInput) {
    throw new IngestionError('Output database path must not point to an input CSV file.');
  }

  let parentInfo;
  try {
    parentInfo = await stat(path.dirname(resolvedOutput));
  } catch (error) {
    throw new IngestionError(
      `Output database directory does not exist or is inaccessible${safeErrorCode(error)}.`,
    );
  }
  if (!parentInfo.isDirectory()) {
    throw new IngestionError('Output database parent path is not a directory.');
  }

  try {
    await stat(resolvedOutput);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new IngestionError(
        `Could not verify output database path${safeErrorCode(error)}.`,
      );
    }
    return resolvedOutput;
  }
  throw new IngestionError(
    'Output database already exists; choose a new output path to avoid overwriting it.',
  );
}

async function closeResources(connection, instance) {
  const errors = [];
  if (connection) {
    try {
      connection.closeSync();
    } catch (error) {
      errors.push(`connection close failed (${safeErrorType(error)})`);
    }
  }
  if (instance) {
    try {
      instance.closeSync();
    } catch (error) {
      errors.push(`database instance close failed (${safeErrorType(error)})`);
    }
  }
  return errors;
}

function makeIngredientExtractorFunction() {
  return DuckDBScalarFunction.create({
    name: 'extract_generic_ingredients',
    parameterTypes: [VARCHAR],
    returnType: VARCHAR,
    specialHandling: true,
    mainFunction: (_functionInfo, inputChunk, outputVector) => {
      const source = inputChunk.getColumnVector(0);
      for (let rowIndex = 0; rowIndex < inputChunk.rowCount; rowIndex += 1) {
        const description = source.getItem(rowIndex);
        outputVector.setItem(rowIndex, extractGenericIngredients(description));
      }
      outputVector.flush();
    },
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage());
    return;
  }
  if (args.length > 2) {
    throw new IngestionError(usage());
  }

  const inputDirectory = path.resolve(args[0] ?? defaultInputDirectory);
  const requestedOutputPath = args[1] ?? defaultDatabasePath;
  await requireDirectory(inputDirectory);

  const inputPaths = requiredFiles.map(([fileName]) => path.join(inputDirectory, fileName));
  for (let index = 0; index < requiredFiles.length; index += 1) {
    await requireRegularFile(inputPaths[index], requiredFiles[index][0]);
  }
  const outputPath = await validateOutputPath(requestedOutputPath, inputPaths);
  const runId = randomUUID();
  const auditEntries = [];
  let temporaryDirectory;
  const temporaryDatabasePath = () =>
    path.join(temporaryDirectory, path.basename(outputPath));
  let instance;
  let connection;
  let ingredientFunction;
  let transactionStarted = false;
  let stage = 'database initialization';
  let failureMessage;
  let tableReports = [];
  let outputPublished = false;

  try {
    // mkdtemp gives this run an exclusive, invocation-owned location for the DB and WAL.
    temporaryDirectory = await mkdtemp(
      path.join(path.dirname(outputPath), `.${path.basename(outputPath)}-ingest-`),
    );
    instance = await DuckDBInstance.create(temporaryDatabasePath());
    connection = await instance.connect();
    ingredientFunction = makeIngredientExtractorFunction();
    connection.registerScalarFunction(ingredientFunction);
    await runStatement(connection, 'BEGIN TRANSACTION');
    transactionStarted = true;

    for (let index = 0; index < requiredFiles.length; index += 1) {
      const [fileName, tableName] = requiredFiles[index];
      stage = `import of ${fileName}`;
      const csvPath = quoteSqlString(inputPaths[index]);
      const sourceViewName = `source_${tableName}`;
      const rawViewName = `raw_text_${tableName}`;
      const distinctViewName = `distinct_raw_${tableName}`;
      const qualityViewName = `quality_${tableName}`;

      await runStatement(connection, `
        CREATE TEMP VIEW ${quoteIdentifier(rawViewName)} AS
        SELECT * FROM read_csv_auto(
          ${csvPath}, header = true, all_varchar = true,
          sample_size = -1, ignore_errors = false
        )
      `);
      const rawSchemaRows = await readRows(
        connection,
        `DESCRIBE SELECT * FROM ${quoteIdentifier(rawViewName)}`,
      );
      const rawColumnNames = rawSchemaRows.map((row) => String(row[0]));
      const availableColumns = new Map(rawColumnNames.map((name) => [name.toLowerCase(), name]));
      stage = `required-column validation for ${tableName}`;
      const missingRequiredColumns = requiredColumnsByTable[tableName]
        .filter((columnName) => !availableColumns.has(columnName.toLowerCase()));
      if (missingRequiredColumns.length > 0) {
        throw new IngestionError(
          `Required columns are missing from ${tableName}: ${missingRequiredColumns.join(', ')}.`,
        );
      }

      const requestedVarcharOverrides = [
        ...(dateFieldsByTable[tableName] ?? []),
        ...(tableName === 'observations' ? ['VALUE'] : []),
        ...PSEUDONYMIZED_DIRECT_IDENTIFIER_FIELDS[tableName].map(({ column }) => column),
      ];
      const varcharOverrides = [...new Set(requestedVarcharOverrides.map((columnName) =>
        availableColumns.get(columnName.toLowerCase()),
      ).filter(Boolean))];
      const dateTypeOverrides = varcharOverrides
        .map((columnName) => `${quoteSqlString(columnName)}: 'VARCHAR'`)
        .join(', ');

      // Inference remains strict; date strings are kept as written until their prefix is cast.
      stage = `import of ${fileName}`;
      await runStatement(connection, `
        CREATE TEMP VIEW ${quoteIdentifier(sourceViewName)} AS
        SELECT * FROM read_csv_auto(
          ${csvPath}, header = true, sample_size = -1,
          ignore_errors = false, types = {${dateTypeOverrides}}
        )
      `);
      const schemaRows = await readRows(
        connection,
        `DESCRIBE SELECT * FROM ${quoteIdentifier(sourceViewName)}`,
      );
      const columns = schemaRows.map((row) => ({
        name: String(row[0]),
        type: String(row[1]),
      }));
      const keyColumn = tableName === 'patients' ? availableColumns.get('id') : availableColumns.get('patient');
      const sourceCount = await countRelationRows(connection, quoteIdentifier(rawViewName));
      await runStatement(connection, `
        CREATE TEMP VIEW ${quoteIdentifier(distinctViewName)} AS
        SELECT DISTINCT * FROM ${quoteIdentifier(rawViewName)}
      `);
      const distinctCount = await countRelationRows(connection, quoteIdentifier(distinctViewName));
      const duplicateCount = sourceCount - distinctCount;
      addAuditEntry(auditEntries, tableName, 'ROWS_SOURCE', sourceCount, 'source');
      addAuditEntry(
        auditEntries,
        tableName,
        'EXACT_FULL_ROW_DUPLICATE_REMOVED',
        duplicateCount,
        'removed',
      );

      // Optional blanks are descriptive counts; they can overlap row-rejection counts.
      for (const columnName of rawColumnNames) {
        const missingCount = await countMissingValues(connection, distinctViewName, columnName);
        addAuditEntry(
          auditEntries,
          tableName,
          `MISSING_FIELD_${columnName.toUpperCase()}`,
          missingCount,
          'reported',
          'Field-value count; may overlap row-rejection accounting.',
        );
      }

      const reasonCases = [];
      const missingKey = `${quoteIdentifier(keyColumn)} IS NULL OR trim(CAST(${quoteIdentifier(keyColumn)} AS VARCHAR)) = ''`;
      reasonCases.push(`WHEN ${missingKey} THEN 'REJECTED_MISSING_REQUIRED_PATIENT_KEY'`);
      for (const candidate of dateFieldsByTable[tableName] ?? []) {
        const dateColumn = availableColumns.get(candidate.toLowerCase());
        if (dateColumn) {
          reasonCases.push(
            `WHEN ${invalidDateCondition(dateColumn)} THEN 'REJECTED_INVALID_DATE_${candidate.toUpperCase()}'`,
          );
        }
      }
      if (tableName !== 'patients') {
        reasonCases.push(`WHEN NOT EXISTS (
          SELECT 1 FROM patients p
          WHERE CAST(p.${quoteIdentifier('Id')} AS VARCHAR) = CAST(r.${quoteIdentifier(keyColumn)} AS VARCHAR)
        ) THEN 'REJECTED_UNKNOWN_PATIENT_REFERENCE'`);
      }
      await runStatement(connection, `
        CREATE TEMP VIEW ${quoteIdentifier(qualityViewName)} AS
        SELECT r.*,
          CASE ${reasonCases.join(' ')} ELSE NULL END AS reject_reason
        FROM ${quoteIdentifier(distinctViewName)} r
      `);

      const rejectionRows = await readRows(connection, `
        SELECT reject_reason, COUNT(*)
        FROM ${quoteIdentifier(qualityViewName)}
        WHERE reject_reason IS NOT NULL
        GROUP BY reject_reason
        ORDER BY reject_reason
      `);
      for (const [reasonCode, count] of rejectionRows) {
        addAuditEntry(auditEntries, tableName, String(reasonCode), count, 'rejected');
      }

      const dateColumnNames = new Set(
        (dateFieldsByTable[tableName] ?? []).map((columnName) => columnName.toLowerCase()),
      );
      const projectedColumns = columns.map((column) => {
        const quotedColumn = quoteIdentifier(column.name);
        const sourceColumn = `r.${quotedColumn}`;
        if (!dateColumnNames.has(column.name.toLowerCase())) {
          return `CAST(${sourceColumn} AS ${column.type}) AS ${quotedColumn}`;
        }
        const trimmed = `trim(CAST(${sourceColumn} AS VARCHAR))`;
        const datePrefix = `regexp_extract(${trimmed}, '^([0-9]{4}-[0-9]{2}-[0-9]{2})', 1)`;
        return `CASE
          WHEN ${sourceColumn} IS NULL OR ${trimmed} = '' THEN NULL
          ELSE TRY_CAST(${datePrefix} AS DATE)
        END AS ${quotedColumn}`;
      });
      if (tableName === 'medications') {
        projectedColumns.push(
          ...medicationNormalizationProjection(
            quoteIdentifier('DESCRIPTION'),
            quoteIdentifier('CODE'),
          ),
        );
      }
      if (tableName === 'observations') {
        projectedColumns.push(
          ...observationUnitNormalizationProjection(
            quoteIdentifier('CODE'),
            quoteIdentifier('UNITS'),
            quoteIdentifier('VALUE'),
          ),
        );
      }
      await runStatement(connection, `
        CREATE TABLE ${quoteIdentifier(tableName)} AS
        SELECT ${projectedColumns.join(', ')}
        FROM ${quoteIdentifier(qualityViewName)} r
        WHERE reject_reason IS NULL
      `);
      const acceptedCount = await countRelationRows(connection, quoteIdentifier(tableName));
      addAuditEntry(auditEntries, tableName, 'ROWS_ACCEPTED', acceptedCount, 'accepted');
      await assertAuditReconciliation(
        auditEntries,
        tableName,
      );

      const outputSchemaRows = await readRows(
        connection,
        `DESCRIBE SELECT * FROM ${quoteIdentifier(tableName)}`,
      );
      tableReports.push({
        table: tableName,
        rowCount: String(acceptedCount),
        columns: outputSchemaRows.map((row) => ({ name: String(row[0]), type: String(row[1]) })),
      });

      if (tableName === 'medications') {
        for (const status of ['mapped', 'unmapped']) {
          const rows = await readRows(connection, `
            SELECT COUNT(*) FILTER (WHERE ${quoteIdentifier('GENERIC_NAME_STATUS')} = '${status}')
            FROM ${quoteIdentifier(tableName)}
          `);
          addAuditEntry(auditEntries, tableName, `GENERIC_NAME_${status.toUpperCase()}`,
            rows[0]?.[0] ?? 0, status === 'unmapped' ? 'normalization_incomplete' : 'reported');
        }
      }
      if (tableName === 'observations') {
        for (const status of ['canonical', 'converted', 'conversion_failed', 'incompatible', 'unmapped', 'missing']) {
          const rows = await readRows(connection, `
            SELECT COUNT(*) FILTER (WHERE ${quoteIdentifier('UNIT_NORMALIZATION_STATUS')} = '${status}')
            FROM ${quoteIdentifier(tableName)}
          `);
          addAuditEntry(auditEntries, tableName, `UNIT_${status.toUpperCase()}`,
            rows[0]?.[0] ?? 0,
            ['incompatible', 'unmapped', 'conversion_failed'].includes(status)
              ? 'retained_unconverted' : 'reported');
        }
      }
    }

    for (const tableName of requiredFiles.map(([, name]) => name)) {
      const orphanCount = tableName === 'patients' ? '0' : await countOrphanPatientKeys(connection, tableName);
      if (orphanCount !== '0') throw new IngestionError(`Post-filter patient-reference validation failed for ${tableName}.`);
    }

    stage = 'database commit';
    await runStatement(connection, 'COMMIT');
    transactionStarted = false;
  } catch (error) {
    failureMessage = safeFailureMessage(error, stage);
    if (stage.startsWith('import of ')) {
      const failedFile = stage.slice('import of '.length);
      const failedTable = requiredFiles.find(([fileName]) => fileName === failedFile)?.[1] ?? 'unknown';
      if (!auditEntries.some((entry) => entry.table === failedTable && entry.reasonCode === 'FILE_IMPORT_FAILURE')) {
        addAuditEntry(
          auditEntries,
          failedTable,
          'FILE_IMPORT_FAILURE',
          null,
          'failed',
          'Exact rejected-row count unavailable; the file import failed as a whole.',
        );
      }
    } else {
      addAuditEntry(
        auditEntries,
        'pipeline',
        `${stage.toUpperCase().replaceAll(/[^A-Z0-9]+/g, '_')}_FAILURE`,
        null,
        'failed',
        'No row-level count applies to this pipeline-stage failure.',
      );
    }
    if (transactionStarted && connection) {
      try {
        await runStatement(connection, 'ROLLBACK');
        failureMessage += ' Transaction rollback completed.';
      } catch (rollbackError) {
        failureMessage += ` Transaction rollback also failed (${safeErrorType(rollbackError)}).`;
      }
      transactionStarted = false;
    }
  }

  const closeErrors = [];
  try {
    ingredientFunction?.destroySync();
  } catch (error) {
    closeErrors.push(`ingredient function cleanup failed (${safeErrorType(error)})`);
  }
  closeErrors.push(...await closeResources(connection, instance));
  if (closeErrors.length > 0) {
    const closeMessage = ` Resource cleanup: ${closeErrors.join('; ')}.`;
    failureMessage = failureMessage
      ? `${failureMessage}${closeMessage}`
      : `Database resource cleanup failed.${closeMessage}`;
  }

  if (!failureMessage) {
    try {
      // link() fails with EEXIST instead of replacing a database created after validation.
      await link(temporaryDatabasePath(), outputPath);
      outputPublished = true;
    } catch (error) {
      failureMessage =
        `Could not publish the completed database without overwriting an existing file (${safeErrorType(error)}${safeErrorCode(error)}).`;
      addAuditEntry(
        auditEntries,
        'pipeline',
        'DATABASE_PUBLICATION_FAILURE',
        null,
        'failed',
        'Database publication failed; no row-level count applies.',
      );
    }
  }

  if (temporaryDirectory) {
    try {
      // This directory was created exclusively by this invocation, so its DB/WAL files are ours.
      await rm(temporaryDirectory, { recursive: true, force: false });
    } catch (cleanupError) {
      const cleanupMessage =
        ` Temporary database cleanup failed (${safeErrorType(cleanupError)}${safeErrorCode(cleanupError)}).`;
      addAuditEntry(
        auditEntries,
        'pipeline',
        'TEMPORARY_CLEANUP_FAILURE',
        null,
        'failed',
        'Temporary cleanup failure; no row-level count applies.',
      );
      failureMessage = failureMessage
        ? `${failureMessage}${cleanupMessage}`
        : `Database was published to ${outputPath}, but temporary-file cleanup failed.${cleanupMessage}`;
    }
  }

  let auditReportPath;
  try {
    auditReportPath = await writeAuditSidecar(
      outputPath,
      runId,
      failureMessage ? 'failed' : 'success',
      auditEntries,
    );
  } catch (auditError) {
    const detail = auditError instanceof IngestionError
      ? auditError.message
      : `Aggregate audit sidecar write failed (${safeErrorType(auditError)}${safeErrorCode(auditError)}).`;
    failureMessage = failureMessage
      ? `${failureMessage} ${detail}`
      : outputPublished
        ? `Database was published to ${outputPath}, but ${detail}`
        : detail;
  }

  if (failureMessage) {
    if (auditReportPath) failureMessage += ` Aggregate audit report: ${auditReportPath}.`;
    throw new IngestionError(failureMessage);
  }
  console.log(JSON.stringify({
    databasePath: outputPath,
    auditReportPath,
    tables: tableReports,
  }, null, 2));
}

try {
  await main();
} catch (error) {
  const message = error instanceof IngestionError
    ? error.message
    : `Ingestion failed (${safeErrorType(error)}${safeErrorCode(error)}). Error text is withheld to protect source data.`;
  console.error(message);
  process.exitCode = 1;
}
