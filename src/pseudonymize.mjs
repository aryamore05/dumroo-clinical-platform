
import { createHmac } from 'node:crypto';
import { link, mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { DuckDBInstance, DuckDBScalarFunction, VARCHAR } from '@duckdb/node-api';
import {
  OMITTED_NONRESEARCH_PATIENT_FIELDS,
  PSEUDONYMIZED_DIRECT_IDENTIFIER_FIELDS,
} from './identifier-policy.mjs';

const defaultInputPath = 'data/dumroo-clinical.duckdb';
const defaultOutputPath = 'data/dumroo-sanitized.duckdb';
const tableNames = ['patients', 'conditions', 'medications', 'observations'];
const childTableNames = ['conditions', 'medications', 'observations'];
const safeErrorCodes = new Set([
  'EACCES', 'EEXIST', 'EINVAL', 'EIO', 'EMFILE', 'ENFILE', 'ENOENT',
  'ENOSPC', 'ENOTDIR', 'EPERM', 'EXDEV',
]);

class SafeFailure extends Error {}

function usage() {
  return [
    'Usage: node src/pseudonymize.mjs [input-database-path] [output-database-path]',
    `Defaults: input=${defaultInputPath}; output=${defaultOutputPath}`,
    'Set DUMROO_PSEUDONYM_KEY to exactly 64 hexadecimal characters before running.',
  ].join('\n');
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`;
}

function quoteSqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function safeErrorType(error) {
  return error?.name || 'DatabaseError';
}

function safeErrorCode(error) {
  return safeErrorCodes.has(error?.code) ? ` (${error.code})` : '';
}

function safeFailure(error, stage) {
  if (error instanceof SafeFailure) return error.message;
  return `${stage} failed (${safeErrorType(error)}${safeErrorCode(error)}). DuckDB error text is withheld because it may include source data.`;
}

function readSecret() {
  const secretText = process.env.DUMROO_PSEUDONYM_KEY;
  if (!secretText) {
    throw new SafeFailure('DUMROO_PSEUDONYM_KEY is required; no output or temporary database was created.');
  }
  if (!/^[0-9a-fA-F]{64}$/.test(secretText)) {
    throw new SafeFailure('DUMROO_PSEUDONYM_KEY must be exactly 64 hexadecimal characters; no output or temporary database was created.');
  }
  return Buffer.from(secretText, 'hex');
}

function makePatientPseudonymFunction(secret) {
  return DuckDBScalarFunction.create({
    name: 'patient_pseudonym',
    parameterTypes: [VARCHAR],
    returnType: VARCHAR,
    specialHandling: true,
    mainFunction: (_functionInfo, inputChunk, outputVector) => {
      const inputVector = inputChunk.getColumnVector(0);

      // DuckDB invokes this callback once per vector-sized chunk. The vectors
      // are callback-scoped; write every row in this chunk and flush once.
      for (let rowIndex = 0; rowIndex < inputChunk.rowCount; rowIndex += 1) {
        const sourceId = inputVector.getItem(rowIndex);

        if (sourceId === null || sourceId.trim() === '') {
          // Preserve missing/blank keys exactly so validation can count them later.
          outputVector.setItem(rowIndex, sourceId);
          continue;
        }

        // Keep the namespace fixed across all four tables and never expose sourceId.
        const digest = createHmac('sha256', secret)
          .update(`patient\0${sourceId}`, 'utf8')
          .digest('hex');

        outputVector.setItem(rowIndex, `patient_${digest}`);
      }

      outputVector.flush();
    },
  });
}

function makeIdentifierSurrogateFunction(secret) {
  return DuckDBScalarFunction.create({
    name: 'identifier_surrogate',
    parameterTypes: [VARCHAR, VARCHAR],
    returnType: VARCHAR,
    specialHandling: true,
    mainFunction: (_functionInfo, inputChunk, outputVector) => {
      const domainVector = inputChunk.getColumnVector(0);
      const valueVector = inputChunk.getColumnVector(1);

      for (let rowIndex = 0; rowIndex < inputChunk.rowCount; rowIndex += 1) {
        const domain = domainVector.getItem(rowIndex);
        const sourceValue = valueVector.getItem(rowIndex);

        if (sourceValue === null || sourceValue.trim() === '') {
          outputVector.setItem(rowIndex, sourceValue);
          continue;
        }

        if (typeof domain !== 'string' || domain.length === 0) {
          throw new Error('Identifier surrogate domain is invalid.');
        }

        // Domain separation prevents equal source text in different identifier
        // fields from producing linkable surrogates. Values are never logged.
        const digest = createHmac('sha256', secret)
          .update(`identifier\0${domain}\0${sourceValue}`, 'utf8')
          .digest('hex');

        outputVector.setItem(rowIndex, `surrogate_${digest}`);
      }

      outputVector.flush();
    },
  });
}

function surrogateProjection({ column, domain }) {
  return `identifier_surrogate(${quoteSqlString(domain)}, CAST(${quoteIdentifier(column)} AS VARCHAR)) AS ${quoteIdentifier(column)}`;
}

async function runStatement(connection, sql) {
  const result = await connection.run(sql);
  result.closeSync();
}

async function readAggregateRows(connection, sql) {
  const reader = await connection.runAndReadAll(sql);

  try {
    return reader.getRows();
  } finally {
    reader.closeSync();
  }
}

async function countRows(connection, tableReference) {
  const rows = await readAggregateRows(
    connection,
    `SELECT COUNT(*) FROM ${tableReference}`,
  );

  if (!rows.length || rows[0][0] === undefined || rows[0][0] === null) {
    throw new SafeFailure('A table row-count query returned no result.');
  }

  return String(rows[0][0]);
}

async function validatePaths(inputPath, outputPath) {
  let inputInfo;

  try {
    inputInfo = await stat(inputPath);
  } catch (error) {
    throw new SafeFailure(`Input database is missing or inaccessible${safeErrorCode(error)}.`);
  }

  if (!inputInfo.isFile()) {
    throw new SafeFailure('Input database path is not a regular file.');
  }

  const resolvedInput = path.resolve(inputPath);
  const resolvedOutput = path.resolve(outputPath);
  const canonicalInput = process.platform === 'win32'
    ? resolvedInput.toLowerCase()
    : resolvedInput;
  const canonicalOutput = process.platform === 'win32'
    ? resolvedOutput.toLowerCase()
    : resolvedOutput;

  if (canonicalInput === canonicalOutput) {
    throw new SafeFailure('Input and output database paths must be different.');
  }

  let outputDirectoryInfo;

  try {
    outputDirectoryInfo = await stat(path.dirname(resolvedOutput));
  } catch (error) {
    throw new SafeFailure(`Output directory does not exist or is inaccessible${safeErrorCode(error)}.`);
  }

  if (!outputDirectoryInfo.isDirectory()) {
    throw new SafeFailure('Output database parent path is not a directory.');
  }

  try {
    await stat(resolvedOutput);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new SafeFailure(`Could not verify output database path${safeErrorCode(error)}.`);
    }

    return { resolvedInput, resolvedOutput };
  }

  throw new SafeFailure('Output database already exists; it was not modified.');
}

async function validatePatientKeys(connection, sourcePrefix, targetPrefix) {
  const patientResults = {};
  const sourcePatients = `${sourcePrefix}.${quoteIdentifier('patients')}`;
  const targetPatients = targetPrefix === ''
    ? quoteIdentifier('patients')
    : `${targetPrefix}.${quoteIdentifier('patients')}`;

  for (const [label, tableReference] of [
    ['source', sourcePatients],
    ['sanitized', targetPatients],
  ]) {
    const rows = await readAggregateRows(connection, `
      SELECT
        COUNT(*) FILTER (
          WHERE "Id" IS NULL OR trim(CAST("Id" AS VARCHAR)) = ''
        ) AS missing_keys,
        COUNT(*) FILTER (
          WHERE "Id" IS NOT NULL AND trim(CAST("Id" AS VARCHAR)) <> ''
        ) - COUNT(DISTINCT CASE
          WHEN "Id" IS NOT NULL AND trim(CAST("Id" AS VARCHAR)) <> ''
          THEN CAST("Id" AS VARCHAR)
        END) AS duplicate_key_excess
      FROM ${tableReference}
    `);

    patientResults[label] = {
      missingKeys: String(rows[0]?.[0] ?? 0),
      duplicateKeyExcess: String(rows[0]?.[1] ?? 0),
    };
  }

  return patientResults;
}

async function validateChildKeys(connection, tableName, sourcePrefix, targetPrefix) {
  const sourceTable = `${sourcePrefix}.${quoteIdentifier(tableName)}`;
  const targetTable = targetPrefix === ''
    ? quoteIdentifier(tableName)
    : `${targetPrefix}.${quoteIdentifier(tableName)}`;
  const sourceParent = `${sourcePrefix}.${quoteIdentifier('patients')}`;
  const targetParent = targetPrefix === ''
    ? quoteIdentifier('patients')
    : `${targetPrefix}.${quoteIdentifier('patients')}`;

  async function summarize(child, parent) {
    const childKey = `CAST(c.${quoteIdentifier('PATIENT')} AS VARCHAR)`;

    const rows = await readAggregateRows(connection, `
      SELECT
        COUNT(*) FILTER (
          WHERE c.${quoteIdentifier('PATIENT')} IS NULL OR trim(${childKey}) = ''
        ) AS missing_keys,
        COUNT(*) FILTER (
          WHERE c.${quoteIdentifier('PATIENT')} IS NOT NULL
            AND trim(${childKey}) <> ''
            AND NOT EXISTS (
              SELECT 1 FROM ${parent} p
              WHERE CAST(p.${quoteIdentifier('Id')} AS VARCHAR) = ${childKey}
            )
        ) AS orphan_keys
      FROM ${child} c
    `);

    return {
      missingKeys: String(rows[0]?.[0] ?? 0),
      orphanKeys: String(rows[0]?.[1] ?? 0),
    };
  }

  return {
    source: await summarize(sourceTable, sourceParent),
    sanitized: await summarize(targetTable, targetParent),
  };
}

async function closeResources(connection, instance, scalarFunctions) {
  const errors = [];

  // Destroy every registered function while the connection is still alive.
  for (const scalarFunction of scalarFunctions) {
    try {
      scalarFunction?.destroySync();
    } catch (error) {
      errors.push(`scalar function cleanup failed (${safeErrorType(error)})`);
    }
  }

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

async function countProjectionDifferences(
  connection,
  tableName,
  sourcePrefix,
  directIdentifierFields,
  sourceColumns = new Set(),
) {
  const sourceTable = `${sourcePrefix}.${quoteIdentifier(tableName)}`;
  const targetTable = quoteIdentifier(tableName);
  const keyColumn = tableName === 'patients' ? 'Id' : 'PATIENT';
  const dateColumn = tableName === 'observations'
    ? 'DATE'
    : tableName === 'patients'
      ? 'BIRTHDATE'
      : 'START';

  const columns = tableName === 'patients'
    ? [dateColumn]
    : tableName === 'observations'
      ? [
          dateColumn, 'CODE', 'DESCRIPTION', 'VALUE', 'UNITS',
          'CANONICAL_UNIT',
          ...(sourceColumns.has('canonical_value') ? ['CANONICAL_VALUE'] : []),
          'UNIT_NORMALIZATION_STATUS',
        ]
      : tableName === 'medications'
        ? [dateColumn, 'CODE', 'DESCRIPTION', 'GENERIC_NAME', 'GENERIC_NAME_STATUS']
        : [dateColumn, 'CODE', 'DESCRIPTION'];

  const project = (relation, isSource) => [
    `${isSource
      ? `patient_pseudonym(CAST(${relation}.${quoteIdentifier(keyColumn)} AS VARCHAR))`
      : `${relation}.${quoteIdentifier(keyColumn)}`} AS ${quoteIdentifier(keyColumn)}`,
    ...columns.map(
      (column) => `${relation}.${quoteIdentifier(column)} AS ${quoteIdentifier(column)}`,
    ),
    ...directIdentifierFields.map(({ column, domain }) => isSource
      ? `identifier_surrogate(${quoteSqlString(domain)}, CAST(${relation}.${quoteIdentifier(column)} AS VARCHAR)) AS ${quoteIdentifier(column)}`
      : `${relation}.${quoteIdentifier(column)} AS ${quoteIdentifier(column)}`),
  ].join(', ');

  const rows = await readAggregateRows(connection, `
    SELECT COUNT(*) FROM (
      (SELECT ${project('s', true)} FROM ${sourceTable} s
       EXCEPT ALL
       SELECT ${project('t', false)} FROM ${targetTable} t)
      UNION ALL
      (SELECT ${project('t', false)} FROM ${targetTable} t
       EXCEPT ALL
       SELECT ${project('s', true)} FROM ${sourceTable} s)
    ) differences
  `);

  return String(rows[0]?.[0] ?? '0');
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage());
    return;
  }

  if (args.length > 2) throw new SafeFailure(usage());

  // Validate the secret before creating the temp directory or any database file.
  const secret = readSecret();

  try {
    const inputPath = path.resolve(args[0] ?? defaultInputPath);
    const outputPath = path.resolve(args[1] ?? defaultOutputPath);
    const validatedPaths = await validatePaths(inputPath, outputPath);

    let temporaryDirectory;

    try {
      temporaryDirectory = await mkdtemp(
        path.join(
          path.dirname(validatedPaths.resolvedOutput),
          `.${path.basename(validatedPaths.resolvedOutput)}-pseudonymize-`,
        ),
      );
    } catch (error) {
      throw new SafeFailure(
        `Could not create invocation-owned temporary storage (${safeErrorType(error)}${safeErrorCode(error)}).`,
      );
    }

    const temporaryDatabasePath = path.join(
      temporaryDirectory,
      path.basename(validatedPaths.resolvedOutput),
    );

    let instance;
    let connection;
    const scalarFunctions = [];
    let sourceAttached = false;
    let transactionStarted = false;
    let stage = 'database initialization';
    let failureMessage;
    let validationReport;
    let published = false;

    try {
      instance = await DuckDBInstance.create(temporaryDatabasePath);
      connection = await instance.connect();

      stage = 'read-only source attachment';
      await runStatement(
        connection,
        `ATTACH ${quoteSqlString(validatedPaths.resolvedInput)} AS raw_source (READ_ONLY)`,
      );
      sourceAttached = true;

      scalarFunctions.push(makePatientPseudonymFunction(secret));
      scalarFunctions.push(makeIdentifierSurrogateFunction(secret));

      for (const scalarFunction of scalarFunctions) {
        connection.registerScalarFunction(scalarFunction);
      }

      stage = 'output transaction start';
      transactionStarted = true;
      await runStatement(connection, 'BEGIN TRANSACTION');

      const sourceTableCounts = new Map();
      const directIdentifierFieldsByTable = new Map();
      const sourceColumnsByTable = new Map();

      for (const tableName of tableNames) {
        stage = `source count for ${tableName}`;

        sourceTableCounts.set(
          tableName,
          await countRows(connection, `raw_source.${quoteIdentifier(tableName)}`),
        );

        const sourceSchema = await readAggregateRows(
          connection,
          `DESCRIBE SELECT * FROM raw_source.${quoteIdentifier(tableName)}`,
        );

        const sourceColumns = new Set(
          sourceSchema.map((row) => String(row[0]).toLowerCase()),
        );

        sourceColumnsByTable.set(tableName, sourceColumns);

        directIdentifierFieldsByTable.set(
          tableName,
          PSEUDONYMIZED_DIRECT_IDENTIFIER_FIELDS[tableName].filter(
            ({ column }) => sourceColumns.has(column.toLowerCase()),
          ),
        );
      }

      const tableProjections = {
        patients: [
          `patient_pseudonym(CAST(${quoteIdentifier('Id')} AS VARCHAR)) AS ${quoteIdentifier('Id')}`,
          quoteIdentifier('BIRTHDATE'),
          ...directIdentifierFieldsByTable.get('patients').map(surrogateProjection),
        ],
        conditions: [
          quoteIdentifier('START'),
          `patient_pseudonym(CAST(${quoteIdentifier('PATIENT')} AS VARCHAR)) AS ${quoteIdentifier('PATIENT')}`,
          quoteIdentifier('CODE'),
          quoteIdentifier('DESCRIPTION'),
          ...directIdentifierFieldsByTable.get('conditions').map(surrogateProjection),
        ],
        medications: [
          quoteIdentifier('START'),
          `patient_pseudonym(CAST(${quoteIdentifier('PATIENT')} AS VARCHAR)) AS ${quoteIdentifier('PATIENT')}`,
          quoteIdentifier('CODE'),
          quoteIdentifier('DESCRIPTION'),
          quoteIdentifier('GENERIC_NAME'),
          quoteIdentifier('GENERIC_NAME_STATUS'),
          ...directIdentifierFieldsByTable.get('medications').map(surrogateProjection),
        ],
        observations: [
          quoteIdentifier('DATE'),
          `patient_pseudonym(CAST(${quoteIdentifier('PATIENT')} AS VARCHAR)) AS ${quoteIdentifier('PATIENT')}`,
          quoteIdentifier('CODE'),
          quoteIdentifier('DESCRIPTION'),
          quoteIdentifier('VALUE'),
          quoteIdentifier('UNITS'),
          quoteIdentifier('CANONICAL_UNIT'),
          ...(sourceColumnsByTable.get('observations').has('canonical_value')
            ? [quoteIdentifier('CANONICAL_VALUE')]
            : []),
          quoteIdentifier('UNIT_NORMALIZATION_STATUS'),
          ...directIdentifierFieldsByTable.get('observations').map(surrogateProjection),
        ],
      };

      const createStatements = tableNames.map((tableName) => `
        CREATE TABLE ${quoteIdentifier(tableName)} AS
        SELECT ${tableProjections[tableName].join(',\n        ')}
        FROM raw_source.${quoteIdentifier(tableName)}
      `);

      for (let index = 0; index < tableNames.length; index += 1) {
        stage = `transform ${tableNames[index]}`;
        await runStatement(connection, createStatements[index]);
      }

      stage = 'aggregate validation';
      const tableReports = [];

      for (const tableName of tableNames) {
        const sourceRows = sourceTableCounts.get(tableName);
        const sanitizedRows = await countRows(connection, quoteIdentifier(tableName));

        if (sourceRows !== sanitizedRows) {
          throw new SafeFailure(`Row-count validation failed for ${tableName}.`);
        }

        const projectionDifferences = await countProjectionDifferences(
          connection,
          tableName,
          'raw_source',
          directIdentifierFieldsByTable.get(tableName),
          sourceColumnsByTable.get(tableName),
        );

        if (projectionDifferences !== '0') {
          throw new SafeFailure(`Preserved-row validation failed for ${tableName}.`);
        }

        tableReports.push({ table: tableName, sourceRows, sanitizedRows });
      }

      const patientKeyReport = await validatePatientKeys(connection, 'raw_source', '');

      if (
        patientKeyReport.source.missingKeys !== patientKeyReport.sanitized.missingKeys
        || patientKeyReport.source.duplicateKeyExcess !== patientKeyReport.sanitized.duplicateKeyExcess
      ) {
        throw new SafeFailure('Patient-key validation changed during pseudonymization.');
      }

      const childKeyReports = {};

      for (const tableName of childTableNames) {
        const keys = await validateChildKeys(connection, tableName, 'raw_source', '');

        if (
          keys.source.missingKeys !== keys.sanitized.missingKeys
          || keys.source.orphanKeys !== keys.sanitized.orphanKeys
        ) {
          throw new SafeFailure(
            `Foreign-key validation changed during pseudonymization for ${tableName}.`,
          );
        }

        if (keys.source.orphanKeys !== '0') {
          throw new SafeFailure(
            `Orphan-key validation failed for ${tableName}: ${keys.source.orphanKeys} child row(s) reference patients absent from patients; sanitized database was not published.`,
          );
        }

        childKeyReports[tableName] = keys;
      }

      validationReport = {
        tables: tableReports,
        patientKeys: patientKeyReport,
        childKeys: childKeyReports,
        rowsPreserved: true,
        directIdentifierColumnsPseudonymized: true,
        nonResearchPatientColumnsOmitted: OMITTED_NONRESEARCH_PATIENT_FIELDS,
        retainedProjectionDifferences: '0',
      };

      stage = 'database commit';
      await runStatement(connection, 'COMMIT');
      transactionStarted = false;

      stage = 'database checkpoint';
      await runStatement(connection, 'CHECKPOINT');
    } catch (error) {
      failureMessage = safeFailure(error, stage);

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

    if (sourceAttached && connection) {
      try {
        await runStatement(connection, 'DETACH raw_source');
        sourceAttached = false;
      } catch (detachError) {
        const detachMessage = ` Source detach failed (${safeErrorType(detachError)}).`;
        failureMessage = failureMessage
          ? `${failureMessage}${detachMessage}`
          : detachMessage.trim();
      }
    }

    const closeErrors = await closeResources(connection, instance, scalarFunctions);

    if (closeErrors.length > 0) {
      const closeMessage = ` Resource cleanup: ${closeErrors.join('; ')}.`;
      failureMessage = failureMessage
        ? `${failureMessage}${closeMessage}`
        : `Database resource cleanup failed.${closeMessage}`;
    }

    if (!failureMessage) {
      try {
        // link() publishes atomically and fails instead of replacing a raced-in destination.
        await link(temporaryDatabasePath, validatedPaths.resolvedOutput);
        published = true;
      } catch (error) {
        failureMessage = error?.code === 'EEXIST'
          ? 'Could not publish: the destination already exists and was not modified.'
          : `Could not publish the sanitized database without overwriting an existing file (${safeErrorType(error)}${safeErrorCode(error)}).`;
      }
    }

    try {
      // mkdtemp created this directory for this invocation; its DB/WAL files are ours to clean.
      await rm(temporaryDirectory, { recursive: true, force: false });
    } catch (cleanupError) {
      const cleanupMessage = ` Temporary database cleanup failed (${safeErrorType(cleanupError)}${safeErrorCode(cleanupError)}).`;

      failureMessage = failureMessage
        ? `${failureMessage}${cleanupMessage}`
        : published
          ? `Sanitized database was published successfully to ${validatedPaths.resolvedOutput}; it already exists and was not removed. Temporary-file cleanup failed.${cleanupMessage}`
          : `Temporary database cleanup failed before publication; no output database was published.${cleanupMessage}`;
    }

    if (failureMessage) throw new SafeFailure(failureMessage);

    console.log(JSON.stringify({
      databasePath: validatedPaths.resolvedOutput,
      status: 'SUCCESS',
      validation: validationReport,
    }, null, 2));
  } finally {
    secret.fill(0);
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof SafeFailure
    ? error.message
    : `Pseudonymization failed (${safeErrorType(error)}${safeErrorCode(error)}). DuckDB error text is withheld to protect source data.`;

  console.error(`Status: FAILED. ${message}`);
  process.exitCode = 1;
}
