import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import fsPromises from 'node:fs/promises';
import { DuckDBInstance } from '@duckdb/node-api';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { runPipeline } from '../src/pipeline.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const testKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const sourceMarkers = [
  'synthetic-name-marker',
  'synthetic-domain-separated-marker',
  'synthetic-address-marker',
  'synthetic-national-id-marker',
  'synthetic-passport-marker',
  '00000123',
  'synthetic-encounter-marker',
  'synthetic-payer-marker',
  'synthetic-source-patient-key',
];
let importSequence = 0;

async function withTemporaryDirectory(callback) {
  const directory = await mkdtemp(path.join(projectRoot, 'data', '.pipeline-test-'));
  try {
    await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function writeSyntheticCsvs(directory) {
  await writeFile(
    path.join(directory, 'patients.csv'),
    'Id,BIRTHDATE,DEATHDATE,SSN,DRIVERS,PASSPORT,PREFIX,FIRST,LAST,SUFFIX,MAIDEN,MARITAL,RACE,ETHNICITY,GENDER,BIRTHPLACE,ADDRESS,CITY,STATE,COUNTY,ZIP,LAT,LON,HEALTHCARE_EXPENSES,HEALTHCARE_COVERAGE\nsynthetic-source-patient-key,1980-01-02,,synthetic-domain-separated-marker,00000123,synthetic-passport-marker,,synthetic-domain-separated-marker,synthetic-name-marker,,,,,,,,synthetic-address-marker,,,,,,,1,1\n',
    'utf8',
  );
  await writeFile(
    path.join(directory, 'conditions.csv'),
    'START,STOP,PATIENT,ENCOUNTER,CODE,DESCRIPTION\n2018-01-01,,synthetic-source-patient-key,synthetic-encounter-marker,44054006,Diabetes\n',
    'utf8',
  );
  await writeFile(
    path.join(directory, 'medications.csv'),
    'START,STOP,PATIENT,PAYER,ENCOUNTER,CODE,DESCRIPTION,BASE_COST,PAYER_COVERAGE,DISPENSES,TOTALCOST,REASONCODE,REASONDESCRIPTION\n2020-01-01,,synthetic-source-patient-key,synthetic-payer-marker,synthetic-encounter-marker,1,metformin,1,0,1,1,,\n',
    'utf8',
  );
  await writeFile(
    path.join(directory, 'observations.csv'),
    'DATE,PATIENT,ENCOUNTER,CODE,DESCRIPTION,VALUE,UNITS,TYPE\n2022-01-01,synthetic-source-patient-key,synthetic-encounter-marker,4548-4,HbA1c,6.0,%,numeric\n',
    'utf8',
  );
}

async function readSanitizedIdentifiers(databasePath) {
  const instance = await DuckDBInstance.create(databasePath, { access_mode: 'READ_ONLY' });
  let connection;
  let reader;
  try {
    connection = await instance.connect();
    reader = await connection.runAndReadAll('SELECT "Id" FROM patients');
    const patientRows = reader.getRows();
    reader.closeSync();
    reader = await connection.runAndReadAll(`
      SELECT 'conditions' AS table_name, "PATIENT" FROM conditions
      UNION ALL SELECT 'medications', "PATIENT" FROM medications
      UNION ALL SELECT 'observations', "PATIENT" FROM observations
    `);
    const childRows = reader.getRows();
    reader.closeSync();
    reader = await connection.runAndReadAll(`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_name IN ('patients','conditions','medications','observations')
      ORDER BY table_name, ordinal_position
    `);
    const schema = reader.getRows();
    reader.closeSync();
    reader = await connection.runAndReadAll('SELECT "SSN", "DRIVERS", "FIRST", "ADDRESS", "PREFIX" FROM patients');
    const patientDirectIdentifiers = reader.getRows()[0];
    reader.closeSync();
    reader = await connection.runAndReadAll(`
      SELECT 'conditions', "ENCOUNTER" FROM conditions
      UNION ALL SELECT 'medications', "ENCOUNTER" FROM medications
      UNION ALL SELECT 'observations', "ENCOUNTER" FROM observations
    `);
    const encounterSurrogates = reader.getRows().map((row) => String(row[1]));
    reader.closeSync();
    reader = await connection.runAndReadAll('SELECT "PAYER" FROM medications');
    const payerSurrogate = reader.getRows()[0][0];
    reader.closeSync();
    reader = undefined;

    const allTextValues = [];
    for (const tableName of ['patients', 'conditions', 'medications', 'observations']) {
      const tableReader = await connection.runAndReadAll(`SELECT * FROM "${tableName}"`);
      try {
        for (const row of tableReader.getRows()) {
          for (const value of row) if (typeof value === 'string') allTextValues.push(value);
        }
      } finally {
        tableReader.closeSync();
      }
    }
    return {
      patientId: String(patientRows[0][0]),
      childIds: childRows.map((row) => String(row[1])),
      patientDirectIdentifiers,
      encounterSurrogates,
      payerSurrogate,
      schema: schema.map((row) => `${row[0]}.${row[1]}`),
      allTextValues,
    };
  } finally {
    try { reader?.closeSync(); } catch { /* best-effort test cleanup */ }
    try { connection?.closeSync(); } finally { instance.closeSync(); }
  }
}

async function importCliStage(scriptPath, args, environment) {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  const originalKey = process.env.DUMROO_PSEUDONYM_KEY;
  const originalLink = fsPromises.link;
  const originalLog = console.log;
  const originalError = console.error;
  const output = [];
  process.argv = [process.execPath, scriptPath, ...args];
  process.exitCode = undefined;
  process.env.DUMROO_PSEUDONYM_KEY = environment.DUMROO_PSEUDONYM_KEY;
  console.log = (...values) => output.push(values.map(String).join(' '));
  console.error = (...values) => output.push(values.map(String).join(' '));
  fsPromises.link = (source, destination) =>
    copyFile(source, destination, constants.COPYFILE_EXCL);
  syncBuiltinESMExports();
  try {
    const importUrl = path.basename(scriptPath) === 'validate-research-query.mjs'
      ? pathToFileURL(scriptPath).href
      : `${pathToFileURL(scriptPath).href}?pipeline-test=${++importSequence}`;
    await import(importUrl);
    return { code: process.exitCode ?? 0, output: output.join('\n') };
  } finally {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    console.log = originalLog;
    console.error = originalError;
    fsPromises.link = originalLink;
    syncBuiltinESMExports();
    if (originalKey === undefined) delete process.env.DUMROO_PSEUDONYM_KEY;
    else process.env.DUMROO_PSEUDONYM_KEY = originalKey;
  }
}

test('pipeline runs real stages on synthetic CSVs and returns aggregates only', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const outputRoot = path.join(directory, 'outputs');
    await mkdir(inputDirectory);
    await writeSyntheticCsvs(inputDirectory);
    const markerPath = path.join(outputRoot, 'keep.txt');
    await mkdir(outputRoot);
    await writeFile(markerPath, 'pre-existing marker', 'utf8');

    const stages = [];
    const stageLogs = [];
    const runOptions = {
      outputRoot,
      environment: { DUMROO_PSEUDONYM_KEY: testKey },
      executeStage: async (scriptPath, args, environment) => {
        stages.push(path.basename(scriptPath));
        const stageResult = await importCliStage(scriptPath, args, environment);
        stageLogs.push(stageResult.output);
        return stageResult;
      },
    };
    const result = await runPipeline(inputDirectory, runOptions);

    assert.deepEqual(stages, ['ingest.mjs', 'pseudonymize.mjs', 'validate-research-query.mjs']);
    assert.equal(result.status, 'SUCCESS');
    assert.deepEqual(result.researchSummary, {
      eligibleAdultsWithType2Diabetes: 1,
      qualifyingPatients: 1,
    });
    assert.deepEqual(result.stages, {
      ingestion: 'passed',
      pseudonymization: 'passed',
      researchQuery: 'passed',
      validation: 'passed',
    });
    assert.equal(await readFile(markerPath, 'utf8'), 'pre-existing marker');
    const rawPath = path.join(result.outputDirectory, 'dumroo-clinical.duckdb');
    await assert.rejects(access(rawPath));
    assert.equal(await access(result.databases.sanitized).then(() => true), true);
    assert.equal('raw' in result.databases, false);

    const outputFiles = await readdir(result.outputDirectory);
    const auditFiles = outputFiles.filter((name) => name.startsWith('dumroo-clinical.duckdb.audit.'));
    assert.equal(auditFiles.length, 1, 'aggregate audit sidecar remains after raw database removal');
    const auditText = await readFile(path.join(result.outputDirectory, auditFiles[0]), 'utf8');
    const sanitized = await readSanitizedIdentifiers(result.databases.sanitized);
    assert.match(sanitized.patientId, /^patient_[0-9a-f]{64}$/);
    assert.deepEqual(sanitized.childIds, [sanitized.patientId, sanitized.patientId, sanitized.patientId]);
    for (const replaced of [
      'patients.SSN', 'patients.DRIVERS', 'patients.PASSPORT', 'patients.PREFIX',
      'patients.FIRST', 'patients.LAST', 'patients.SUFFIX', 'patients.MAIDEN',
      'patients.BIRTHPLACE', 'patients.ADDRESS', 'patients.CITY', 'patients.STATE',
      'patients.COUNTY', 'patients.ZIP', 'patients.LAT', 'patients.LON',
      'conditions.ENCOUNTER', 'medications.PAYER', 'medications.ENCOUNTER', 'observations.ENCOUNTER',
    ]) {
      assert.equal(sanitized.schema.includes(replaced), true, `${replaced} should have a surrogate column`);
    }
    for (const omitted of [
      'patients.DEATHDATE', 'patients.MARITAL', 'patients.RACE', 'patients.ETHNICITY',
      'patients.GENDER', 'patients.HEALTHCARE_EXPENSES', 'patients.HEALTHCARE_COVERAGE',
    ]) assert.equal(sanitized.schema.includes(omitted), false, `${omitted} should remain omitted`);
    assert.match(String(sanitized.patientDirectIdentifiers[0]), /^surrogate_[0-9a-f]{64}$/);
    assert.match(String(sanitized.patientDirectIdentifiers[1]), /^surrogate_[0-9a-f]{64}$/);
    assert.equal(
      sanitized.patientDirectIdentifiers[1],
      `surrogate_${createHmac('sha256', Buffer.from(testKey, 'hex'))
        .update('identifier\0id:drivers-license\0' + '00000123', 'utf8').digest('hex')}`,
      'numeric-looking identifier text keeps its leading zeros through ingestion',
    );
    assert.notEqual(
      sanitized.patientDirectIdentifiers[0],
      sanitized.patientDirectIdentifiers[2],
      'the same source text in ID and name domains must produce different surrogates',
    );
    assert.match(String(sanitized.patientDirectIdentifiers[3]), /^surrogate_[0-9a-f]{64}$/);
    assert.deepEqual(
      sanitized.encounterSurrogates,
      Array(3).fill(sanitized.encounterSurrogates[0]),
      'the shared encounter domain must preserve cross-table consistency',
    );
    assert.match(sanitized.encounterSurrogates[0], /^surrogate_[0-9a-f]{64}$/);
    assert.match(String(sanitized.payerSurrogate), /^surrogate_[0-9a-f]{64}$/);
    assert.equal(sanitized.patientDirectIdentifiers[4], null, 'blank identifier fields remain missing');
    for (const marker of sourceMarkers) {
      assert.equal(sanitized.allTextValues.includes(marker), false);
      assert.equal(auditText.includes(marker), false);
      assert.equal(JSON.stringify(result).includes(marker), false);
      assert.equal(stageLogs.join('\n').includes(marker), false);
    }
    assert.equal(auditText.includes(testKey), false);
    assert.equal(JSON.stringify(result).includes(testKey), false);

    stages.length = 0;
    stageLogs.length = 0;
    const secondResult = await runPipeline(inputDirectory, runOptions);
    const secondSanitized = await readSanitizedIdentifiers(secondResult.databases.sanitized);
    assert.equal(secondSanitized.patientId, sanitized.patientId, 'patient surrogate is stable across runs');
    assert.deepEqual(
      secondSanitized.patientDirectIdentifiers.slice(0, 4),
      sanitized.patientDirectIdentifiers.slice(0, 4),
      'direct-identifier surrogates are stable across runs',
    );
    assert.deepEqual(secondSanitized.encounterSurrogates, sanitized.encounterSurrogates);
    assert.equal(secondSanitized.payerSurrogate, sanitized.payerSurrogate);
    const safeOutput = JSON.stringify(result);
    assert.equal(safeOutput.includes('synthetic-source-patient-key'), false);
    assert.equal(safeOutput.includes(testKey), false);
  });
});

test('pipeline launches actual stage processes with collision-safe synthetic publication', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const outputRoot = path.join(directory, 'outputs');
    const publicationHook = path.join(directory, 'publication-hook.mjs');
    await mkdir(inputDirectory);
    await writeSyntheticCsvs(inputDirectory);
    await writeFile(publicationHook, `
      import { constants } from 'node:fs';
      import fsPromises from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      fsPromises.link = (source, destination) =>
        fsPromises.copyFile(source, destination, constants.COPYFILE_EXCL);
      syncBuiltinESMExports();
    `, 'utf8');

    const inheritedNodeOptions = process.env.NODE_OPTIONS ?? '';
    const result = await runPipeline(inputDirectory, {
      outputRoot,
      environment: {
        ...process.env,
        DUMROO_PSEUDONYM_KEY: testKey,
        NODE_OPTIONS: `${inheritedNodeOptions} --import=${pathToFileURL(publicationHook).href}`.trim(),
      },
    });

    assert.equal(result.status, 'SUCCESS');
    assert.deepEqual(result.researchSummary, {
      eligibleAdultsWithType2Diabetes: 1,
      qualifyingPatients: 1,
    });
    await assert.rejects(access(path.join(result.outputDirectory, 'dumroo-clinical.duckdb')));
    assert.equal(await access(result.databases.sanitized).then(() => true), true);
  });
});

test('pipeline stops on a failed stage and removes only its invocation output', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const outputRoot = path.join(directory, 'outputs');
    await mkdir(inputDirectory);
    await writeSyntheticCsvs(inputDirectory);
    await mkdir(outputRoot);
    const markerPath = path.join(outputRoot, 'keep.txt');
    await writeFile(markerPath, 'do not remove', 'utf8');
    const executed = [];

    await assert.rejects(
      runPipeline(inputDirectory, {
        outputRoot,
        executeStage: async (scriptPath) => {
          executed.push(path.basename(scriptPath));
          return { code: 1 };
        },
      }),
      /ingest\.mjs failed/,
    );

    assert.deepEqual(executed, ['ingest.mjs']);
    assert.deepEqual(await readdir(outputRoot), ['keep.txt']);
    assert.equal(await readFile(markerPath, 'utf8'), 'do not remove');
  });
});

test('failure after ingestion removes run-owned raw database and audit while preserving unrelated files', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const outputRoot = path.join(directory, 'outputs');
    await mkdir(inputDirectory);
    await writeSyntheticCsvs(inputDirectory);
    await mkdir(outputRoot);
    const markerPath = path.join(outputRoot, 'pre-existing.txt');
    await writeFile(markerPath, 'keep this file', 'utf8');

    await assert.rejects(
      runPipeline(inputDirectory, {
        outputRoot,
        environment: { DUMROO_PSEUDONYM_KEY: testKey },
        executeStage: async (scriptPath, args, environment) => {
          if (path.basename(scriptPath) === 'pseudonymize.mjs') return { code: 1 };
          return importCliStage(scriptPath, args, environment);
        },
      }),
      /pseudonymize\.mjs failed/,
    );

    assert.deepEqual(await readdir(outputRoot), ['pre-existing.txt']);
    assert.equal(await readFile(markerPath, 'utf8'), 'keep this file');
  });
});

test('raw database cleanup failure is reported without claiming removal', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const outputRoot = path.join(directory, 'outputs');
    await mkdir(inputDirectory);
    await writeSyntheticCsvs(inputDirectory);

    let runDirectory;
    await assert.rejects(
      runPipeline(inputDirectory, {
        outputRoot,
        environment: { DUMROO_PSEUDONYM_KEY: testKey },
        executeStage: (scriptPath, args, environment) => importCliStage(scriptPath, args, environment),
        removeRawArtifacts: async (directoryPath) => {
          runDirectory = directoryPath;
          throw new Error('synthetic cleanup failure');
        },
      }),
      (error) => {
        assert.match(error.message, /Raw database cleanup could not be confirmed/);
        assert.match(error.message, /manual review/);
        return true;
      },
    );

    const outputFiles = await readdir(runDirectory);
    assert.equal(outputFiles.includes('dumroo-clinical.duckdb'), true);
    assert.equal(outputFiles.includes('dumroo-sanitized.duckdb'), true);
    assert.equal(outputFiles.some((name) => name.startsWith('dumroo-clinical.duckdb.audit.')), true);
  });
});

test('pipeline rejects missing or invalid input before creating outputs', async () => {
  await withTemporaryDirectory(async (directory) => {
    const outputRoot = path.join(directory, 'outputs');
    await assert.rejects(runPipeline(undefined, { outputRoot }), /input data directory is required/i);
    await assert.rejects(runPipeline(path.join(directory, 'missing'), { outputRoot }), /missing or inaccessible/i);
    await assert.rejects(access(outputRoot));
  });
});

test('pipeline fails safely and cleans run-owned outputs when the ingestion audit report is missing', async () => {
  await withTemporaryDirectory(async (directory) => {
    const inputDirectory = path.join(directory, 'csv');
    const outputRoot = path.join(directory, 'outputs');
    await mkdir(inputDirectory);
    await writeSyntheticCsvs(inputDirectory);
    await mkdir(outputRoot);
    const markerPath = path.join(outputRoot, 'keep.txt');
    await writeFile(markerPath, 'preserve', 'utf8');
    const executed = [];

    await assert.rejects(
      runPipeline(inputDirectory, {
        outputRoot,
        environment: { DUMROO_PSEUDONYM_KEY: testKey },
        executeStage: async (scriptPath, args, environment) => {
          executed.push(path.basename(scriptPath));
          const result = await importCliStage(scriptPath, args, environment);
          if (path.basename(scriptPath) === 'ingest.mjs') {
            const auditName = (await readdir(path.dirname(args[1])))
              .find((name) => name.startsWith(`${path.basename(args[1])}.audit.`));
            await rm(path.join(path.dirname(args[1]), auditName));
          }
          return result;
        },
      }),
      /aggregate audit report is missing or ambiguous/,
    );

    assert.deepEqual(executed, ['ingest.mjs']);
    assert.deepEqual(await readdir(outputRoot), ['keep.txt']);
    assert.equal(await readFile(markerPath, 'utf8'), 'preserve');
  });
});
