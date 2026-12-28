import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import fsPromises from 'node:fs/promises';
import { constants } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { DuckDBInstance } from '@duckdb/node-api';
import { RESEARCH_SUMMARY_SQL } from '../src/research-query.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
// Fixed synthetic test key only. Never use this value for production data.
const TEST_ONLY_PSEUDONYM_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
let cliImportSequence = 0;

async function runCliModule(scriptName, args, environment = {}, {
  copyForPublication = false,
  afterPathValidation,
} = {}) {
  const modulePath = path.join(projectRoot, 'src', scriptName);
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  const originalLog = console.log;
  const originalError = console.error;
  const originalKey = process.env.DUMROO_PSEUDONYM_KEY;
  const originalLink = fsPromises.link;
  const originalMkdtemp = fsPromises.mkdtemp;
  const capturedOutput = [];
  let importFailed = false;
  let cliExitCode;
  let publicationPatched = false;
  let tempHookPatched = false;

  process.argv = [process.execPath, modulePath, ...args];
  process.exitCode = undefined;
  Object.assign(process.env, environment);
  console.log = (...values) => capturedOutput.push(values.map(String).join(' '));
  console.error = (...values) => capturedOutput.push(values.map(String).join(' '));
  try {
    if (copyForPublication) {
      // This Windows test environment denies hard-link creation. Keep the real
      // CLI and transformation path, substituting an exclusive copy only for
      // publication; native hard-link behavior remains outside this test.
      fsPromises.link = (source, destination) =>
        fsPromises.copyFile(source, destination, constants.COPYFILE_EXCL);
      publicationPatched = true;
    }
    if (afterPathValidation) {
      fsPromises.mkdtemp = async (prefix, ...options) => {
        await afterPathValidation();
        return originalMkdtemp.call(fsPromises, prefix, ...options);
      };
      tempHookPatched = true;
    }
    if (publicationPatched || tempHookPatched) syncBuiltinESMExports();
    const moduleUrl = `${pathToFileURL(modulePath).href}?synthetic-test=${++cliImportSequence}`;
    await import(moduleUrl);
  } catch {
    importFailed = true;
  } finally {
    cliExitCode = process.exitCode;
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    console.log = originalLog;
    console.error = originalError;
    if (publicationPatched) {
      fsPromises.link = originalLink;
    }
    if (tempHookPatched) fsPromises.mkdtemp = originalMkdtemp;
    if (publicationPatched || tempHookPatched) syncBuiltinESMExports();
    if (originalKey === undefined) delete process.env.DUMROO_PSEUDONYM_KEY;
    else process.env.DUMROO_PSEUDONYM_KEY = originalKey;
  }
  return {
    succeeded: !importFailed && (cliExitCode === undefined || cliExitCode === 0),
    output: capturedOutput.join('\n'),
  };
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

async function closeResources(connection, instance) {
  let failed = false;
  for (const close of [
    () => connection?.closeSync(),
    () => instance?.closeSync(),
  ]) {
    try {
      close();
    } catch {
      failed = true;
    }
  }
  assert.equal(failed, false, 'temporary DuckDB resources must close');
}

async function withTemporaryDirectory(callback) {
  // Keep temporary databases on the writable project volume for the CLI scripts.
  const directory = await mkdtemp(path.join(projectRoot, 'data', '.adversarial-test-'));
  try {
    await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function readAuditReport(directory, outputFileName) {
  const matches = (await readdir(directory)).filter((name) =>
    name.startsWith(`${outputFileName}.audit.`) && name.endsWith('.json'),
  );
  assert.equal(matches.length, 1, 'one collision-safe aggregate audit sidecar should be created');
  return JSON.parse(await readFile(path.join(directory, matches[0]), 'utf8'));
}

function auditEntry(report, table, reasonCode) {
  return report.entries.find((entry) => entry.table === table && entry.reasonCode === reasonCode);
}

async function createResearchFixture() {
  const instance = await DuckDBInstance.create(':memory:');
  let connection;
  try {
    connection = await instance.connect();
    await runStatement(connection, 'CREATE TABLE patients (Id VARCHAR, BIRTHDATE DATE)');
    await runStatement(connection, 'CREATE TABLE medications (PATIENT VARCHAR, START DATE, DESCRIPTION VARCHAR)');
    await runStatement(connection, 'CREATE TABLE conditions (PATIENT VARCHAR, CODE BIGINT)');
    await runStatement(connection, 'CREATE TABLE observations (PATIENT VARCHAR, CODE VARCHAR, UNITS VARCHAR, DATE DATE, VALUE VARCHAR)');

    for (const syntheticId of ['synthetic-unit-a', 'synthetic-unit-b']) {
      await runStatement(connection, `INSERT INTO patients VALUES ('${syntheticId}', DATE '1980-01-01')`);
      await runStatement(connection, `INSERT INTO medications VALUES ('${syntheticId}', DATE '2020-01-01', 'metformin')`);
      await runStatement(connection, `INSERT INTO conditions VALUES ('${syntheticId}', 44054006)`);
    }
    await runStatement(connection, `
      INSERT INTO observations VALUES
        ('synthetic-unit-a', '4548-4', 'mmol/mol', DATE '2021-01-01', '6.0'),
        ('synthetic-unit-b', '4548-4', '%', DATE '2021-01-01', '6.0')
    `);

    const rows = await readRows(connection, RESEARCH_SUMMARY_SQL);
    return rows[0].map(Number);
  } finally {
    await closeResources(connection, instance);
  }
}

async function createOrphanSourceDatabase(databasePath, orphanTable) {
  const instance = await DuckDBInstance.create(databasePath);
  let connection;
  try {
    connection = await instance.connect();
    await runStatement(connection, 'CREATE TABLE patients (Id VARCHAR, BIRTHDATE DATE)');
    await runStatement(connection, 'CREATE TABLE conditions (START DATE, PATIENT VARCHAR, CODE BIGINT, DESCRIPTION VARCHAR)');
    await runStatement(connection, 'CREATE TABLE medications (START DATE, PATIENT VARCHAR, CODE BIGINT, DESCRIPTION VARCHAR, GENERIC_NAME VARCHAR, GENERIC_NAME_STATUS VARCHAR)');
    await runStatement(connection, 'CREATE TABLE observations (DATE DATE, PATIENT VARCHAR, CODE VARCHAR, DESCRIPTION VARCHAR, VALUE VARCHAR, UNITS VARCHAR, CANONICAL_UNIT VARCHAR, UNIT_NORMALIZATION_STATUS VARCHAR)');
    await runStatement(connection, `INSERT INTO patients VALUES ('synthetic-known-patient', DATE '1980-01-01')`);
    const orphanRows = {
      conditions: `INSERT INTO conditions VALUES (DATE '2020-01-01', 'synthetic-unknown-patient', 44054006, 'Diabetes')`,
      medications: `INSERT INTO medications (START, PATIENT, CODE, DESCRIPTION, GENERIC_NAME, GENERIC_NAME_STATUS) VALUES (DATE '2020-01-01', 'synthetic-unknown-patient', 1, 'Synthetic medication', NULL, 'unmapped')`,
      observations: `INSERT INTO observations (DATE, PATIENT, CODE, DESCRIPTION, VALUE, UNITS, CANONICAL_UNIT, UNIT_NORMALIZATION_STATUS) VALUES (DATE '2020-01-01', 'synthetic-unknown-patient', '4548-4', 'Synthetic observation', '6.0', '%', '%', 'canonical')`,
    };
    await runStatement(connection, orphanRows[orphanTable]);
  } finally {
    await closeResources(connection, instance);
  }
}

async function createDateCsvFixture(inputDirectory, malformedTable, malformedColumn) {
  const dateValues = {
    patients: { BIRTHDATE: '1980-01-02', DEATHDATE: '' },
    conditions: { START: '2018-01-01', STOP: '' },
    medications: { START: '2020-01-01', STOP: '' },
    observations: { DATE: '2022-01-01' },
  };
  dateValues[malformedTable][malformedColumn] = 'not-a-date';
  const csvFiles = {
    'patients.csv': `Id,BIRTHDATE,DEATHDATE\nsynthetic-date-patient,${dateValues.patients.BIRTHDATE},${dateValues.patients.DEATHDATE}\n`,
    'conditions.csv': `START,STOP,PATIENT,ENCOUNTER,CODE,DESCRIPTION\n${dateValues.conditions.START},${dateValues.conditions.STOP},synthetic-date-patient,synthetic-encounter,44054006,Diabetes\n`,
    'medications.csv': `START,STOP,PATIENT,PAYER,ENCOUNTER,CODE,DESCRIPTION,BASE_COST,PAYER_COVERAGE,DISPENSES,TOTALCOST,REASONCODE,REASONDESCRIPTION\n${dateValues.medications.START},${dateValues.medications.STOP},synthetic-date-patient,synthetic-payer,synthetic-encounter,1,Synthetic medication,1,0,1,1,,\n`,
    'observations.csv': `DATE,PATIENT,ENCOUNTER,CODE,DESCRIPTION,VALUE,UNITS,TYPE\n${dateValues.observations.DATE},synthetic-date-patient,synthetic-encounter,4548-4,Synthetic observation,6.0,%,numeric\n`,
  };
  for (const [name, contents] of Object.entries(csvFiles)) {
    await writeFile(path.join(inputDirectory, name), contents, 'utf8');
  }
  return csvFiles;
}

const malformedDateCases = [
  ['patients', 'BIRTHDATE'],
  ['patients', 'DEATHDATE'],
  ['conditions', 'START'],
  ['conditions', 'STOP'],
  ['medications', 'START'],
  ['medications', 'STOP'],
  ['observations', 'DATE'],
];

for (const [tableName, columnName] of malformedDateCases) {
  test(`real ingestion excludes malformed ${tableName}.${columnName} and continues`, async () => {
    await withTemporaryDirectory(async (directory) => {
      const inputDirectory = path.join(directory, 'csv');
      const databasePath = path.join(directory, 'synthetic-raw.duckdb');
      await mkdir(inputDirectory);
      const csvFiles = await createDateCsvFixture(inputDirectory, tableName, columnName);

      const ingestResult = await runCliModule(
        'ingest.mjs',
        [inputDirectory, databasePath],
        {},
        { copyForPublication: true },
      );
      assert.equal(ingestResult.succeeded, true, 'a row-level date error should not fail the whole file');
      assert.equal(ingestResult.output.includes('not-a-date'), false, 'raw date must not be logged');
      assert.equal(ingestResult.output.includes('synthetic-date-patient'), false, 'synthetic identifier must not be logged');
      assert.equal(await pathExists(databasePath), true, 'valid data should still be published');
      const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
      assert.equal(audit.runStatus, 'success');
      assert.equal(auditEntry(audit, tableName, `REJECTED_INVALID_DATE_${columnName}`)?.count, 1);
      assert.equal(auditEntry(audit, tableName, 'ROWS_SOURCE')?.count, 1);
      assert.equal(auditEntry(audit, tableName, 'ROWS_ACCEPTED')?.count, 0);
      assert.equal(
        auditEntry(audit, tableName, 'ROWS_SOURCE')?.count,
        auditEntry(audit, tableName, 'ROWS_ACCEPTED')?.count
          + auditEntry(audit, tableName, 'EXACT_FULL_ROW_DUPLICATE_REMOVED')?.count
          + audit.entries.filter((entry) => entry.table === tableName && entry.status === 'rejected')
            .reduce((sum, entry) => sum + entry.count, 0),
        'source, removed, rejected, and accepted rows must reconcile',
      );
      assert.equal(
        (await readdir(directory)).some((name) => name.startsWith('.synthetic-raw.duckdb-ingest-')),
        false,
        'failed ingestion must clean its invocation-owned temporary directory',
      );
      for (const [name, expectedContents] of Object.entries(csvFiles)) {
        const actualContents = await readFile(path.join(inputDirectory, name), 'utf8');
        assert.equal(actualContents === expectedContents, true, `${name} must remain unchanged`);
      }
    });
  });
}

test('real ingestion allows empty values in configured date columns', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const databasePath = path.join(directory, 'synthetic-raw.duckdb');
    await mkdir(inputDirectory);
    const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
    for (const name of Object.keys(csvFiles)) {
      const contents = await readFile(path.join(inputDirectory, name), 'utf8');
      await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
    }
    const medicationPath = path.join(inputDirectory, 'medications.csv');
    const medicationCsv = await readFile(medicationPath, 'utf8');
    await writeFile(
      medicationPath,
      `${medicationCsv}2020-01-02,,synthetic-date-patient,synthetic-payer,synthetic-encounter-2,2,Metformin Hydrochloride 500 MG Oral Tablet,1,0,1,1,,\n`,
      'utf8',
    );
    const observationsPath = path.join(inputDirectory, 'observations.csv');
    const observations = await readFile(observationsPath, 'utf8');
    await writeFile(
      observationsPath,
      `${observations}2022-01-02,synthetic-date-patient,synthetic-encounter-2,4548-4,Synthetic alternate unit,6.0,mmol/mol,numeric\n2022-01-03,synthetic-date-patient,synthetic-encounter-3,9999-9,Synthetic unmapped test,4.2,mg/dL,numeric\n2022-01-04,synthetic-date-patient,synthetic-encounter-4,10834-0,Synthetic globulin,50,g/L,numeric\n`,
      'utf8',
    );
    const ingestResult = await runCliModule(
      'ingest.mjs',
      [inputDirectory, databasePath],
      {},
      { copyForPublication: true },
    );
    assert.equal(ingestResult.succeeded, true, 'empty values should be accepted');
    assert.equal(await pathExists(databasePath), true, 'successful ingestion should publish output');
    const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
    assert.equal(audit.runStatus, 'success');
    assert.equal(auditEntry(audit, 'patients', 'MISSING_FIELD_DEATHDATE')?.count, 1);
    assert.equal(auditEntry(audit, 'medications', 'GENERIC_NAME_UNMAPPED')?.count, 1);
    assert.equal(auditEntry(audit, 'medications', 'GENERIC_NAME_MAPPED')?.count, 1);
    assert.equal(auditEntry(audit, 'observations', 'UNIT_CANONICAL')?.count, 1);
    assert.equal(auditEntry(audit, 'observations', 'UNIT_CONVERTED')?.count, 1);
    assert.equal(auditEntry(audit, 'observations', 'UNIT_INCOMPATIBLE')?.count, 1);
    assert.equal(auditEntry(audit, 'observations', 'UNIT_UNMAPPED')?.count, 1);
    assert.equal(auditEntry(audit, 'conditions', 'EXACT_FULL_ROW_DUPLICATE_REMOVED')?.count, 0);
    const auditText = JSON.stringify(audit);
    assert.equal(auditText.includes('synthetic-date-patient'), false, 'audit must not include source identifiers');
    assert.equal(auditText.includes('not-a-date'), false, 'audit must not include source date text');

    const instance = await DuckDBInstance.create(databasePath, { access_mode: 'READ_ONLY' });
    let connection;
    try {
      connection = await instance.connect();
      const normalizedRows = await readRows(connection, `
        SELECT GENERIC_NAME, GENERIC_NAME_STATUS FROM medications ORDER BY GENERIC_NAME_STATUS
      `);
      assert.deepEqual(normalizedRows.map((row) => row.map((value) => value ?? null)), [
        ['metformin hydrochloride', 'mapped'],
        [null, 'unmapped'],
      ]);
      const unitRows = await readRows(connection, `
        SELECT CANONICAL_UNIT, UNIT_NORMALIZATION_STATUS FROM observations
        WHERE UNIT_NORMALIZATION_STATUS IN ('canonical', 'incompatible')
        ORDER BY UNIT_NORMALIZATION_STATUS
      `);
      assert.deepEqual(unitRows.map((row) => row.map(String)), [
        ['%', 'canonical'],
        ['null', 'incompatible'],
      ]);
      const originalUnit = await readRows(connection, `
        SELECT UNITS FROM observations WHERE UNIT_NORMALIZATION_STATUS = 'incompatible'
      `);
      assert.equal(originalUnit[0][0], 'mmol/mol', 'original incompatible unit is preserved');
      const unrecognizedUnit = await readRows(connection, `
        SELECT CANONICAL_UNIT, UNIT_NORMALIZATION_STATUS, UNITS
        FROM observations WHERE CODE = '9999-9'
      `);
      assert.deepEqual(unrecognizedUnit[0], [null, 'unmapped', 'mg/dL']);
      const convertedValue = await readRows(connection, `
        SELECT VALUE, UNITS, CANONICAL_VALUE, CANONICAL_UNIT
        FROM observations WHERE CODE = '10834-0'
      `);
      assert.deepEqual(convertedValue[0].map((value) => value ?? null), [
        '50', 'g/L', '5.0', 'g/dL',
      ]);
    } finally {
      await closeResources(connection, instance);
    }
    assert.equal(
      (await readdir(directory)).some((name) => name.startsWith('.synthetic-raw.duckdb-ingest-')),
      false,
      'successful ingestion must clean its temporary database directory',
    );
  });
});

test('exact full-row duplicates are removed before normalization and counted', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const databasePath = path.join(directory, 'synthetic-raw.duckdb');
    await mkdir(inputDirectory);
    const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
    for (const [name, contents] of Object.entries(csvFiles)) {
      await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
    }
    const conditionsPath = path.join(inputDirectory, 'conditions.csv');
    const conditionCsv = await readFile(conditionsPath, 'utf8');
    const duplicateRow = conditionCsv.split('\n')[1];
    await writeFile(conditionsPath, `${conditionCsv}${duplicateRow}\n`, 'utf8');

    const result = await runCliModule('ingest.mjs', [inputDirectory, databasePath], {}, {
      copyForPublication: true,
    });
    assert.equal(result.succeeded, true, 'duplicate rows should be removed without failing ingestion');
    const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
    assert.equal(
      auditEntry(audit, 'conditions', 'EXACT_FULL_ROW_DUPLICATE_REMOVED')?.count,
      1,
    );

    const instance = await DuckDBInstance.create(databasePath, { access_mode: 'READ_ONLY' });
    let connection;
    try {
      connection = await instance.connect();
      const rows = await readRows(connection, 'SELECT COUNT(*) FROM conditions');
      assert.equal(Number(rows[0][0]), 1, 'only one exact full-row copy remains in the database');
    } finally {
      await closeResources(connection, instance);
    }
  });
});

test('rows that only become equal after date normalization are not deduplicated', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const databasePath = path.join(directory, 'synthetic-raw.duckdb');
    await mkdir(inputDirectory);
    const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
    for (const [name, contents] of Object.entries(csvFiles)) {
      await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
    }
    await writeFile(path.join(inputDirectory, 'conditions.csv'), [
      'START,STOP,PATIENT,ENCOUNTER,CODE,DESCRIPTION',
      '2019-01-01T01:00:00Z,,synthetic-date-patient,e1,44054006,Diabetes',
      '2019-01-01T20:00:00Z,,synthetic-date-patient,e1,44054006,Diabetes',
      '',
    ].join('\n'), 'utf8');

    const result = await runCliModule('ingest.mjs', [inputDirectory, databasePath], {}, {
      copyForPublication: true,
    });
    assert.equal(result.succeeded, true);
    const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
    assert.equal(auditEntry(audit, 'conditions', 'ROWS_SOURCE')?.count, 2);
    assert.equal(auditEntry(audit, 'conditions', 'EXACT_FULL_ROW_DUPLICATE_REMOVED')?.count, 0);
    assert.equal(auditEntry(audit, 'conditions', 'ROWS_ACCEPTED')?.count, 2);
    const instance = await DuckDBInstance.create(databasePath, { access_mode: 'READ_ONLY' });
    let connection;
    try {
      connection = await instance.connect();
      const rows = await readRows(connection, 'SELECT COUNT(*) FROM conditions WHERE START = DATE \'2019-01-01\'');
      assert.equal(Number(rows[0][0]), 2);
    } finally {
      await closeResources(connection, instance);
    }
  });
});

test('audit reconciliation is disjoint across duplicate, date, missing-key, orphan, and accepted rows', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const databasePath = path.join(directory, 'synthetic-raw.duckdb');
    await mkdir(inputDirectory);
    const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
    for (const [name, contents] of Object.entries(csvFiles)) {
      await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
    }
    const conditions = [
      'START,STOP,PATIENT,ENCOUNTER,CODE,DESCRIPTION',
      '2019-01-01,,synthetic-date-patient,e1,44054006,Diabetes',
      '2019-01-01,,synthetic-date-patient,e1,44054006,Diabetes',
      'bad-date,,synthetic-date-patient,e2,44054006,Bad date fixture',
      '2019-01-01,, ,e3,44054006,Missing key fixture',
      '2019-01-01,,synthetic-unknown-patient,e4,44054006,Orphan fixture',
      '',
    ].join('\n');
    await writeFile(path.join(inputDirectory, 'conditions.csv'), conditions, 'utf8');
    const result = await runCliModule('ingest.mjs', [inputDirectory, databasePath], {}, {
      copyForPublication: true,
    });
    assert.equal(result.succeeded, true);
    assert.equal(result.output.includes('synthetic-unknown-patient'), false);
    const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
    const entries = audit.entries.filter((entry) => entry.table === 'conditions');
    const source = auditEntry(audit, 'conditions', 'ROWS_SOURCE')?.count;
    const duplicates = auditEntry(audit, 'conditions', 'EXACT_FULL_ROW_DUPLICATE_REMOVED')?.count;
    const accepted = auditEntry(audit, 'conditions', 'ROWS_ACCEPTED')?.count;
    const rejected = entries.filter((entry) => entry.status === 'rejected')
      .reduce((sum, entry) => sum + entry.count, 0);
    assert.deepEqual([source, duplicates, rejected, accepted], [5, 1, 3, 1]);
    assert.equal(source, duplicates + rejected + accepted);
    assert.equal(auditEntry(audit, 'conditions', 'REJECTED_INVALID_DATE_START')?.count, 1);
    assert.equal(auditEntry(audit, 'conditions', 'REJECTED_MISSING_REQUIRED_PATIENT_KEY')?.count, 1);
    assert.equal(auditEntry(audit, 'conditions', 'REJECTED_UNKNOWN_PATIENT_REFERENCE')?.count, 1);
    assert.equal(JSON.stringify(audit).includes('synthetic-date-patient'), false);
    assert.equal(JSON.stringify(audit).includes('bad-date'), false);
  });
});

test('missing required source columns stop ingestion before database publication', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const databasePath = path.join(directory, 'synthetic-raw.duckdb');
    await mkdir(inputDirectory);
    const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
    for (const [name, contents] of Object.entries(csvFiles)) {
      await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
    }
    await writeFile(path.join(inputDirectory, 'observations.csv'),
      'DATE,PATIENT,CODE,DESCRIPTION,VALUE\n2022-01-01,synthetic-date-patient,4548-4,fixture,6.0\n',
      'utf8');
    const result = await runCliModule('ingest.mjs', [inputDirectory, databasePath], {}, {
      copyForPublication: true,
    });
    assert.equal(result.succeeded, false);
    assert.equal(result.output.includes('Required columns are missing from observations: UNITS.'), true);
    assert.equal(result.output.includes('synthetic-date-patient'), false);
    assert.equal(await pathExists(databasePath), false);
    assert.equal(
      (await readdir(directory)).some((name) => name.startsWith('.synthetic-raw.duckdb-ingest-')),
      false,
    );
  });
});

test('null, empty, whitespace-only, and literal null-like text are classified safely', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const databasePath = path.join(directory, 'synthetic-raw.duckdb');
    await mkdir(inputDirectory);
    const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
    for (const [name, contents] of Object.entries(csvFiles)) {
      await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
    }
    const conditionPath = path.join(inputDirectory, 'conditions.csv');
    const conditions = [
      'START,STOP,PATIENT,ENCOUNTER,CODE,DESCRIPTION',
      '2019-01-01,,synthetic-date-patient,e1,44054006,',
      '2019-01-01,,synthetic-date-patient,e2,44054006,   ',
      '2019-01-01,,synthetic-date-patient,e3,44054006,NULL',
      '2019-01-01,,synthetic-date-patient,e4,44054006,N/A',
      '',
    ].join('\n');
    await writeFile(conditionPath, conditions, 'utf8');
    const originalConditions = await readFile(conditionPath);

    const result = await runCliModule('ingest.mjs', [inputDirectory, databasePath], {}, {
      copyForPublication: true,
    });
    assert.equal(result.succeeded, true, 'optional missing descriptions should be retained');
    assert.equal((await readFile(conditionPath)).equals(originalConditions), true, 'source CSV remains byte-for-byte unchanged');
    const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
    assert.equal(auditEntry(audit, 'conditions', 'MISSING_FIELD_DESCRIPTION')?.count, 2);

    const instance = await DuckDBInstance.create(databasePath, { access_mode: 'READ_ONLY' });
    let connection;
    try {
      connection = await instance.connect();
      const rows = await readRows(connection, `
        SELECT COUNT(*) FILTER (WHERE DESCRIPTION = 'NULL'),
               COUNT(*) FILTER (WHERE DESCRIPTION = 'N/A'),
               COUNT(*) FILTER (WHERE DESCRIPTION IS NULL),
               COUNT(*) FILTER (WHERE trim(DESCRIPTION) = '')
        FROM conditions
      `);
      assert.deepEqual(rows[0].map(Number), [1, 1, 1, 1]);
    } finally {
      await closeResources(connection, instance);
    }
  });
});

test('missing required patient keys are rejected with reconciled aggregate accounting', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const databasePath = path.join(directory, 'synthetic-raw.duckdb');
    await mkdir(inputDirectory);
    const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
    for (const [name, contents] of Object.entries(csvFiles)) {
      await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
    }
    const patientPath = path.join(inputDirectory, 'patients.csv');
    const patients = await readFile(patientPath, 'utf8');
    await writeFile(patientPath, patients.replace('synthetic-date-patient,', ',').replace('synthetic-date-patient,', ','), 'utf8');

    const result = await runCliModule('ingest.mjs', [inputDirectory, databasePath], {}, {
      copyForPublication: true,
    });
    assert.equal(result.succeeded, true, 'a row-level missing key should be rejected without stopping the file');
    assert.equal(await pathExists(databasePath), true, 'valid empty tables can still be published');
    assert.equal(result.output.includes('synthetic-date-patient'), false, 'output must not expose the key');
    const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
    assert.equal(audit.runStatus, 'success');
    assert.equal(auditEntry(audit, 'patients', 'REJECTED_MISSING_REQUIRED_PATIENT_KEY')?.count, 1);
    assert.equal(auditEntry(audit, 'patients', 'ROWS_ACCEPTED')?.count, 0);
    assert.equal(auditEntry(audit, 'conditions', 'REJECTED_UNKNOWN_PATIENT_REFERENCE')?.count, 1);
    assert.equal(
      (await readdir(directory)).some((name) => name.startsWith('.synthetic-raw.duckdb-ingest-')),
      false,
      'missing-key failure must clean temporary files',
    );
  });
});

test('missing child patient keys are rejected without trimming or matching blanks', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const databasePath = path.join(directory, 'synthetic-raw.duckdb');
    await mkdir(inputDirectory);
    const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
    for (const [name, contents] of Object.entries(csvFiles)) {
      await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
    }
    const conditionsPath = path.join(inputDirectory, 'conditions.csv');
    const conditions = await readFile(conditionsPath, 'utf8');
    await writeFile(conditionsPath, conditions.replace('synthetic-date-patient', ''), 'utf8');

    const result = await runCliModule('ingest.mjs', [inputDirectory, databasePath], {}, {
      copyForPublication: true,
    });
    assert.equal(result.succeeded, true, 'missing child keys should be rejected row by row');
    assert.equal(await pathExists(databasePath), true);
    assert.equal(result.output.includes('synthetic-date-patient'), false);
    const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
    assert.equal(auditEntry(audit, 'conditions', 'REJECTED_MISSING_REQUIRED_PATIENT_KEY')?.count, 1);
    assert.equal(auditEntry(audit, 'conditions', 'ROWS_ACCEPTED')?.count, 0);
  });
});

test('nonblank patient keys with different whitespace are rejected as unknown references', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const databasePath = path.join(directory, 'synthetic-raw.duckdb');
    await mkdir(inputDirectory);
    const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
    for (const [name, contents] of Object.entries(csvFiles)) {
      await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
    }
    const patientsPath = path.join(inputDirectory, 'patients.csv');
    const patients = await readFile(patientsPath, 'utf8');
    await writeFile(patientsPath, patients.replace('synthetic-date-patient,', 'synthetic-date-patient ,'), 'utf8');

    const result = await runCliModule('ingest.mjs', [inputDirectory, databasePath], {}, {
      copyForPublication: true,
    });
    assert.equal(result.succeeded, true, 'nonblank mismatch is rejected and does not abort the run');
    const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
    assert.equal(auditEntry(audit, 'conditions', 'REJECTED_UNKNOWN_PATIENT_REFERENCE')?.count, 1);
    assert.equal(auditEntry(audit, 'medications', 'REJECTED_UNKNOWN_PATIENT_REFERENCE')?.count, 1);
    assert.equal(auditEntry(audit, 'observations', 'REJECTED_UNKNOWN_PATIENT_REFERENCE')?.count, 1);
    assert.equal(await pathExists(databasePath), true);
  });
});

test('orphan child keys are excluded, accounted, and do not affect publication', async () => {
  for (const orphanTable of ['conditions', 'medications', 'observations']) {
    await withTemporaryDirectory(async (directory) => {
      const inputDirectory = path.join(directory, 'csv');
      const databasePath = path.join(directory, 'synthetic-raw.duckdb');
      await mkdir(inputDirectory);
      const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
      for (const [name, contents] of Object.entries(csvFiles)) {
        await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
      }
      const fileName = `${orphanTable}.csv`;
      const childPath = path.join(inputDirectory, fileName);
      const childCsv = await readFile(childPath, 'utf8');
      await writeFile(childPath, childCsv.replace('synthetic-date-patient', 'synthetic-unknown-patient'), 'utf8');

      const result = await runCliModule('ingest.mjs', [inputDirectory, databasePath], {}, {
        copyForPublication: true,
      });
      assert.equal(result.succeeded, true, `${orphanTable} orphan should be rejected row by row`);
      assert.equal(await pathExists(databasePath), true, 'valid rows should still publish');
      assert.equal(result.output.includes('synthetic-unknown-patient'), false, 'output must not expose the key');
      const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
      assert.equal(audit.runStatus, 'success');
      assert.equal(auditEntry(audit, orphanTable, 'REJECTED_UNKNOWN_PATIENT_REFERENCE')?.count, 1);
      assert.equal(auditEntry(audit, orphanTable, 'ROWS_ACCEPTED')?.count, 0);
      assert.equal(auditEntry(audit, orphanTable, 'ROWS_SOURCE')?.count,
        auditEntry(audit, orphanTable, 'EXACT_FULL_ROW_DUPLICATE_REMOVED')?.count
          + auditEntry(audit, orphanTable, 'ROWS_ACCEPTED')?.count
          + audit.entries.filter((entry) => entry.table === orphanTable && entry.status === 'rejected')
            .reduce((sum, entry) => sum + entry.count, 0));
      assert.equal(
        (await readdir(directory)).some((name) => name.startsWith('.synthetic-raw.duckdb-ingest-')),
        false,
        'orphan failure must clean temporary files',
      );
    });
  }
});

test('malformed CSV shape stops ingestion and does not claim a rejected-row count', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const databasePath = path.join(directory, 'synthetic-raw.duckdb');
    await mkdir(inputDirectory);
    const csvFiles = await createDateCsvFixture(inputDirectory, 'patients', 'BIRTHDATE');
    for (const [name, contents] of Object.entries(csvFiles)) {
      await writeFile(path.join(inputDirectory, name), contents.replace('not-a-date', ''), 'utf8');
    }
    const observationsPath = path.join(inputDirectory, 'observations.csv');
    const observations = await readFile(observationsPath, 'utf8');
    await writeFile(observationsPath, observations.replace('Synthetic observation', 'Synthetic observation,extra-field'), 'utf8');
    const originalCsv = await readFile(observationsPath);

    const result = await runCliModule('ingest.mjs', [inputDirectory, databasePath], {}, {
      copyForPublication: true,
    });
    assert.equal(result.succeeded, false, 'ragged CSV must fail strict import');
    assert.equal(await pathExists(databasePath), false, 'file-level failure must not publish a database');
    assert.equal(result.output.includes('extra-field'), false, 'error output must withhold row contents');
    assert.equal((await readFile(observationsPath)).equals(originalCsv), true, 'source CSV remains unchanged');
    const audit = await readAuditReport(directory, 'synthetic-raw.duckdb');
    assert.equal(audit.runStatus, 'failed');
    const fileFailure = auditEntry(audit, 'pipeline', 'REQUIRED_COLUMN_VALIDATION_FOR_OBSERVATIONS_FAILURE');
    assert.equal(fileFailure?.count, null, 'no exact rejected-row count is claimed');
    assert.equal(fileFailure?.status, 'failed');
    assert.equal(fileFailure?.countNote.includes('No row-level count'), true);
    assert.equal(JSON.stringify(audit).includes('extra-field'), false, 'audit must not contain source row contents');
    assert.equal(
      (await readdir(directory)).some((name) => name.startsWith('.synthetic-raw.duckdb-ingest-')),
      false,
      'file-level failure must clean temporary files',
    );
  });
});

test('shared research SQL excludes a wrong-unit HbA1c and counts the percent result', async () => {
  const [eligibleCount, qualifyingCount] = await createResearchFixture();
  assert.equal(eligibleCount, 2);
  assert.equal(qualifyingCount, 1);
});

for (const orphanTable of ['conditions', 'medications', 'observations']) {
  test(`actual pseudonymization rejects orphan keys in ${orphanTable}`, async () => {
  await withTemporaryDirectory(async (directory) => {
    const sourcePath = path.join(directory, 'synthetic-source.duckdb');
    const outputPath = path.join(directory, 'synthetic-sanitized.duckdb');
    await createOrphanSourceDatabase(sourcePath, orphanTable);
    const originalSourceBytes = await readFile(sourcePath);

    const processResult = await runCliModule('pseudonymize.mjs', [sourcePath, outputPath], {
      DUMROO_PSEUDONYM_KEY: TEST_ONLY_PSEUDONYM_KEY,
    }, { copyForPublication: true });
    assert.equal(processResult.succeeded, false, 'orphan child key must block sanitized publication');
    assert.equal(
      processResult.output.includes(`Orphan-key validation failed for ${orphanTable}: 1 child row(s)`),
      true,
      'failure should report the table and aggregate orphan count only',
    );
    assert.equal(processResult.output.includes('synthetic-unknown-patient'), false);
    assert.equal(processResult.output.includes('synthetic-known-patient'), false);
    assert.equal(await pathExists(outputPath), false, 'orphan failure must not publish output');
    const retainedSourceBytes = await readFile(sourcePath);
    assert.equal(retainedSourceBytes.equals(originalSourceBytes), true, 'source database bytes must remain unchanged');
    assert.equal(
      (await readdir(directory)).some((name) => name.startsWith('.synthetic-sanitized.duckdb-pseudonymize-')),
      false,
      'orphan failure must clean its temporary database directory',
    );

    const sourceInstance = await DuckDBInstance.create(sourcePath, { access_mode: 'READ_ONLY' });
    let sourceConnection;
    try {
      sourceConnection = await sourceInstance.connect();
      const sourceCounts = await readRows(sourceConnection, `
        SELECT
          COUNT(*) AS child_rows,
          COUNT(*) FILTER (WHERE PATIENT = 'synthetic-unknown-patient') AS original_orphan_rows
        FROM ${orphanTable}
      `);
      assert.deepEqual(sourceCounts[0].map(Number), [1, 1], 'source database must remain unchanged');
    } finally {
      await closeResources(sourceConnection, sourceInstance);
    }
  });
  });
}

test('orphan validation preserves a destination created after path preflight', async () => {
  await withTemporaryDirectory(async (directory) => {
    const sourcePath = path.join(directory, 'synthetic-source.duckdb');
    const outputPath = path.join(directory, 'synthetic-sanitized.duckdb');
    const marker = Buffer.from('synthetic marker file; not a database', 'utf8');
    await createOrphanSourceDatabase(sourcePath, 'conditions');

    const processResult = await runCliModule('pseudonymize.mjs', [sourcePath, outputPath], {
      DUMROO_PSEUDONYM_KEY: TEST_ONLY_PSEUDONYM_KEY,
    }, {
      afterPathValidation: async () => writeFile(outputPath, marker, { flag: 'wx' }),
    });
    assert.equal(processResult.succeeded, false, 'orphan validation should fail');
    assert.equal(
      processResult.output.includes('Orphan-key validation failed for conditions: 1 child row(s)'),
      true,
      'the CLI must reach orphan validation after the marker appears',
    );
    assert.equal(processResult.output.includes('already exists'), false, 'must not fail at initial output-exists check');
    const retainedMarker = await readFile(outputPath);
    assert.equal(retainedMarker.equals(marker), true, 'raced-in destination bytes must remain unchanged');
    assert.equal(
      (await readdir(directory)).some((name) => name.startsWith('.synthetic-sanitized.duckdb-pseudonymize-')),
      false,
      'failed run must remove only its temporary database directory',
    );
  });
});
