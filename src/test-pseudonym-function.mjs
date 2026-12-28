import { createHmac } from 'node:crypto';
import { DuckDBInstance, DuckDBScalarFunction, VARCHAR } from '@duckdb/node-api';

// Test-only synthetic secret. This value must never be reused by production.
const TEST_ONLY_SECRET = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex');
const testNames = [
  'deterministic pseudonym across chunks and table contexts',
  'different synthetic IDs produce different pseudonyms',
  'null and blank keys are preserved',
  'installed DuckDB callback handles vectors and nulls as expected',
];

function expectedPseudonym(sourceId) {
  return `patient_${createHmac('sha256', TEST_ONLY_SECRET)
    .update(`patient\0${sourceId}`, 'utf8')
    .digest('hex')}`;
}

function makeTestFunction(callbackStats) {
  return DuckDBScalarFunction.create({
    name: 'test_patient_pseudonym',
    parameterTypes: [VARCHAR],
    returnType: VARCHAR,
    specialHandling: true,
    mainFunction: (_functionInfo, inputChunk, outputVector) => {
      callbackStats.calls += 1;
      const inputVector = inputChunk.getColumnVector(0);
      let alphaSeenInChunk = false;

      for (let rowIndex = 0; rowIndex < inputChunk.rowCount; rowIndex += 1) {
        const sourceId = inputVector.getItem(rowIndex);
        if (sourceId === null || sourceId.trim() === '') {
          outputVector.setItem(rowIndex, sourceId);
          continue;
        }

        const pseudonym = expectedPseudonym(sourceId);
        outputVector.setItem(rowIndex, pseudonym);
        if (sourceId === 'synthetic-patient-alpha') alphaSeenInChunk = true;
      }

      if (alphaSeenInChunk) callbackStats.alphaChunks += 1;
      outputVector.flush();
    },
  });
}

async function closeAll(connection, instance, scalarFunction) {
  let failed = false;
  // Try each cleanup independently so one failed close never skips the others.
  for (const cleanup of [
    () => scalarFunction?.destroySync(),
    () => connection?.closeSync(),
    () => instance?.closeSync(),
  ]) {
    try {
      cleanup();
    } catch {
      failed = true;
    }
  }
  return !failed;
}

async function main() {
  const results = new Map(testNames.map((name) => [name, false]));
  const callbackStats = { calls: 0, alphaChunks: 0 };
  let instance;
  let connection;
  let scalarFunction;
  let rows = [];
  let querySucceeded = false;

  try {
    instance = await DuckDBInstance.create(':memory:');
    connection = await instance.connect();
    scalarFunction = makeTestFunction(callbackStats);
    connection.registerScalarFunction(scalarFunction);

    // All values are synthetic. More than one DuckDB vector is generated;
    // every logical table context repeats the same keys across those chunks.
    const reader = await connection.runAndReadAll(`
      WITH contexts(context) AS (
        VALUES ('patients'), ('conditions'), ('medications'), ('observations')
      ), synthetic AS (
        SELECT
          context,
          i,
          CASE
            WHEN i % 5 = 0 THEN NULL
            WHEN i % 5 = 1 THEN 'synthetic-patient-alpha'
            WHEN i % 5 = 2 THEN ''
            WHEN i % 5 = 3 THEN '   '
            ELSE 'synthetic-patient-beta'
          END AS source_id
        FROM contexts CROSS JOIN range(0, 4096) AS generated(i)
      )
      SELECT context, i, test_patient_pseudonym(source_id)
      FROM synthetic
    `);
    try {
      rows = reader.getRows();
      querySucceeded = true;
    } finally {
      reader.closeSync();
    }

    const pseudonymsByContext = new Map();
    let nullPreserved = true;
    let blankPreserved = true;
    let whitespaceBlankPreserved = true;
    for (const [context, index, pseudonym] of rows) {
      const syntheticIndex = Number(index);
      if (syntheticIndex % 5 === 0 && pseudonym !== null) nullPreserved = false;
      if (syntheticIndex % 5 === 2 && pseudonym !== '') blankPreserved = false;
      if (syntheticIndex % 5 === 3 && pseudonym !== '   ') whitespaceBlankPreserved = false;
      if (syntheticIndex % 5 === 1) {
        const entry = pseudonymsByContext.get(context) ?? {};
        entry.alpha = pseudonym;
        pseudonymsByContext.set(context, entry);
      }
      if (syntheticIndex % 5 === 4) {
        const entry = pseudonymsByContext.get(context) ?? {};
        entry.beta = pseudonym;
        pseudonymsByContext.set(context, entry);
      }
    }

    const contexts = ['patients', 'conditions', 'medications', 'observations'];
    const alphaValues = contexts.map((context) => pseudonymsByContext.get(context)?.alpha);
    const betaValues = contexts.map((context) => pseudonymsByContext.get(context)?.beta);
    results.set(testNames[0],
      querySucceeded
      && rows.length === contexts.length * 4096
      && new Set(alphaValues).size === 1
      && alphaValues[0] === expectedPseudonym('synthetic-patient-alpha')
      && callbackStats.alphaChunks > 1);
    results.set(testNames[1],
      querySucceeded
      && new Set(betaValues).size === 1
      && betaValues[0] === expectedPseudonym('synthetic-patient-beta')
      && alphaValues[0] !== betaValues[0]);
    results.set(testNames[2], querySucceeded && nullPreserved && blankPreserved && whitespaceBlankPreserved);
    results.set(testNames[3],
      querySucceeded
      && callbackStats.calls > 1
      && callbackStats.alphaChunks > 1
      && rows.length === contexts.length * 4096);
  } catch {
    // Keep DuckDB errors and any accidental value-bearing details out of output.
  } finally {
    const cleanupSucceeded = await closeAll(connection, instance, scalarFunction);
    if (!cleanupSucceeded) {
      for (const name of testNames) results.set(name, false);
    }
    TEST_ONLY_SECRET.fill(0);
  }

  let failed = false;
  for (const name of testNames) {
    const passed = results.get(name) === true;
    console.log(`${passed ? 'PASS' : 'FAIL'} ${name}`);
    if (!passed) failed = true;
  }
  process.exitCode = failed ? 1 : 0;
}

await main();
