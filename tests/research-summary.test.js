import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DuckDBConnection, DuckDBInstance, DuckDBResultReader } from '@duckdb/node-api';
import { app as importedIndexApp } from '../src/index.js';
import { createApp } from '../src/research-summary.mjs';

const testApiToken = 'synthetic-test-api-bearer-token';

function createAuthenticatedApp(options = {}) {
  return createApp({ apiToken: testApiToken, audit: () => {}, ...options });
}

function fetchAuthorizedSummary(baseUrl, token = testApiToken) {
  return fetch(`${baseUrl}/api/research/summary`, {
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
}

async function runStatement(connection, sql) {
  const result = await connection.run(sql);
  result.closeSync();
}

async function createSyntheticDatabase(qualifyingCount, patientCount = 12) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dumroo-summary-test-'));
  const databasePath = path.join(directory, 'synthetic.duckdb');
  const instance = await DuckDBInstance.create(databasePath);
  let connection;
  try {
    connection = await instance.connect();
    await runStatement(connection, 'CREATE TABLE patients (Id VARCHAR, BIRTHDATE DATE)');
    await runStatement(connection, 'CREATE TABLE medications (PATIENT VARCHAR, START DATE, DESCRIPTION VARCHAR)');
    await runStatement(connection, 'CREATE TABLE conditions (PATIENT VARCHAR, CODE BIGINT)');
    await runStatement(connection, 'CREATE TABLE observations (PATIENT VARCHAR, CODE VARCHAR, UNITS VARCHAR, DATE DATE, VALUE VARCHAR)');

    for (let index = 1; index <= patientCount; index += 1) {
      const id = `synthetic-test-patient-${index}`;
      await runStatement(connection, `INSERT INTO patients VALUES ('${id}', DATE '1980-04-10')`);
      await runStatement(connection, `INSERT INTO medications VALUES ('${id}', DATE '2020-01-01', 'metformin')`);
      await runStatement(connection, `INSERT INTO conditions VALUES ('${id}', 44054006)`);
      if (index <= qualifyingCount) {
        await runStatement(connection, `INSERT INTO observations VALUES ('${id}', '4548-4', '%', DATE '2021-01-01', '6.0')`);
      }
    }
  } finally {
    try {
      connection?.closeSync();
    } finally {
      instance.closeSync();
    }
  }
  return {
    databasePath,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

async function createAggregateDatabase() {
  const fixture = await createSyntheticDatabase(10, 12);
  const instance = await DuckDBInstance.create(fixture.databasePath);
  let connection;
  try {
    connection = await instance.connect();
    await runStatement(connection, 'ALTER TABLE medications ADD COLUMN GENERIC_NAME VARCHAR');
    await runStatement(connection, 'ALTER TABLE medications ADD COLUMN GENERIC_NAME_STATUS VARCHAR');
    await runStatement(connection, "UPDATE medications SET GENERIC_NAME = 'atorvastatin', GENERIC_NAME_STATUS = 'mapped'");
    await runStatement(connection, "INSERT INTO medications SELECT PATIENT, START, DESCRIPTION, GENERIC_NAME, GENERIC_NAME_STATUS FROM medications WHERE PATIENT = 'synthetic-test-patient-1'");
    await runStatement(connection, "INSERT INTO conditions VALUES ('synthetic-test-patient-1', 44054006)");
    await runStatement(connection, "INSERT INTO observations VALUES ('synthetic-test-patient-1', '4548-4', '%', DATE '2021-01-01', '6.0')");
  } finally {
    try { connection?.closeSync(); } finally { instance.closeSync(); }
  }
  return fixture;
}

async function withServer(app, callback) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('summary returns only aggregate counts for the validated criteria', async () => {
  const fixture = await createSyntheticDatabase(10);
  try {
    const app = createAuthenticatedApp({ databasePath: fixture.databasePath });
    await withServer(app, async (baseUrl) => {
      const response = await fetchAuthorizedSummary(baseUrl);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        eligibleAdultsWithType2Diabetes: { count: 12 },
        qualifyingPatients: { count: 10 },
      });
    });
  } finally {
    await fixture.cleanup();
  }
});

test('missing and invalid bearer credentials receive the same generic 401 without running the query', async () => {
  let queryCalls = 0;
  const auditRecords = [];
  const app = createAuthenticatedApp({
    query: async () => { queryCalls += 1; return [12, 10]; },
    audit: (record) => auditRecords.push(record),
  });
  await withServer(app, async (baseUrl) => {
    const missing = await fetch(`${baseUrl}/api/research/summary`);
    const invalid = await fetch(`${baseUrl}/api/research/summary`, {
      headers: { authorization: `Bearer wrong-${testApiToken}` },
    });
    assert.equal(missing.status, 401);
    assert.equal(invalid.status, 401);
    assert.deepEqual(await missing.json(), { error: 'Unauthorized.' });
    assert.deepEqual(await invalid.json(), { error: 'Unauthorized.' });
    assert.equal(queryCalls, 0);
  });
  assert.deepEqual(auditRecords.map((record) => record.outcome), ['unauthorized', 'unauthorized']);
  assert.equal(JSON.stringify(auditRecords).includes(testApiToken), false);
});

test('authenticated requests use a deterministic per-client request window and safe audit records', async () => {
  let currentTime = 1_000;
  let queryCalls = 0;
  const auditRecords = [];
  const app = createAuthenticatedApp({
    summaryRequestLimit: 2,
    summaryRequestWindowMs: 500,
    now: () => currentTime,
    query: async () => { queryCalls += 1; return [12, 10]; },
    audit: (record) => auditRecords.push(record),
  });
  await withServer(app, async (baseUrl) => {
    assert.equal((await fetchAuthorizedSummary(baseUrl)).status, 200);
    assert.equal((await fetchAuthorizedSummary(baseUrl)).status, 200);
    const limited = await fetch(`${baseUrl}/api/research/summary`, {
      headers: { authorization: `Bearer ${testApiToken}`, 'x-forwarded-for': 'synthetic-other-client' },
    });
    assert.equal(limited.status, 429);
    assert.deepEqual(await limited.json(), { error: 'Too many requests.' });
    currentTime += 500;
    assert.equal((await fetchAuthorizedSummary(baseUrl)).status, 200);
  });
  assert.equal(queryCalls, 3);
  assert.deepEqual(auditRecords.map((record) => record.outcome), [
    'success', 'success', 'rate_limited', 'success',
  ]);
  for (const record of auditRecords) {
    assert.deepEqual(Object.keys(record).sort(), ['event', 'outcome', 'timestamp']);
  }
  assert.equal(JSON.stringify(auditRecords).includes(testApiToken), false);
  assert.equal(JSON.stringify(auditRecords).includes('synthetic-other-client'), false);
});

test('API fails closed when no bearer token is configured', async () => {
  const app = createApp({ apiToken: '', audit: () => {} });
  await withServer(app, async (baseUrl) => {
    const response = await fetchAuthorizedSummary(baseUrl);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: 'Aggregate service is temporarily unavailable.',
    });
  });
});

test('aggregate endpoints require bearer authentication and count distinct patients', async () => {
  const fixture = await createAggregateDatabase();
  try {
    const app = createAuthenticatedApp({ databasePath: fixture.databasePath });
    await withServer(app, async (baseUrl) => {
      const missing = await fetch(`${baseUrl}/api/research/counts/diagnosis?code=44054006`);
      assert.equal(missing.status, 401);
      const diagnosis = await fetch(`${baseUrl}/api/research/counts/diagnosis?code=44054006`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      const lab = await fetch(`${baseUrl}/api/research/counts/lab?code=4548-4&operator=gt&value=5.7&unit=%25`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      const medication = await fetch(`${baseUrl}/api/research/counts/medication?name=ATORVASTATIN`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      assert.equal(diagnosis.status, 200);
      assert.equal(lab.status, 200);
      assert.equal(medication.status, 200);
      assert.deepEqual(await diagnosis.json(), { patientCount: { count: 12 } });
      assert.deepEqual(await lab.json(), { patientCount: { count: 10 } });
      assert.deepEqual(await medication.json(), { patientCount: { count: 12 } });
    });
  } finally {
    await fixture.cleanup();
  }
});

async function createMedicationDatabase(patientCount = 12) {
  const fixture = await createSyntheticDatabase(0, patientCount);
  const instance = await DuckDBInstance.create(fixture.databasePath);
  let connection;
  try {
    connection = await instance.connect();
    await runStatement(connection, 'ALTER TABLE medications ADD COLUMN GENERIC_NAME VARCHAR');
    await runStatement(connection, 'ALTER TABLE medications ADD COLUMN GENERIC_NAME_STATUS VARCHAR');
    await runStatement(connection, "UPDATE medications SET GENERIC_NAME = 'metformin hydrochloride', GENERIC_NAME_STATUS = 'mapped'");
    // A second medication row for one patient must not increase patient counts.
    await runStatement(connection, "INSERT INTO medications SELECT PATIENT, START, DESCRIPTION, GENERIC_NAME, GENERIC_NAME_STATUS FROM medications WHERE PATIENT = 'synthetic-test-patient-1'");
  } finally {
    try { connection?.closeSync(); } finally { instance.closeSync(); }
  }
  return fixture;
}

test('medication count matches a short generic ingredient and its canonical salt name', async () => {
  const fixture = await createMedicationDatabase();
  try {
    const app = createAuthenticatedApp({ databasePath: fixture.databasePath });
    await withServer(app, async (baseUrl) => {
      const shortName = await fetch(`${baseUrl}/api/research/counts/medication?name=metformin`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      const canonicalName = await fetch(`${baseUrl}/api/research/counts/medication?name=metformin%20hydrochloride`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      assert.equal(shortName.status, 200);
      assert.equal(canonicalName.status, 200);
      assert.deepEqual(await shortName.json(), { patientCount: { count: 12 } });
      assert.deepEqual(await canonicalName.json(), { patientCount: { count: 12 } });
    });
  } finally {
    await fixture.cleanup();
  }
});

test('medication count uses whole mapped components and rejects ambiguous names', async () => {
  const fixture = await createMedicationDatabase();
  const instance = await DuckDBInstance.create(fixture.databasePath);
  let connection;
  try {
    connection = await instance.connect();
    await runStatement(connection, "UPDATE medications SET GENERIC_NAME = 'metformin hydrochloride + lisinopril' WHERE PATIENT = 'synthetic-test-patient-1'");
    await runStatement(connection, "UPDATE medications SET GENERIC_NAME = 'lisinopril' WHERE PATIENT = 'synthetic-test-patient-2'");
  } finally {
    try { connection?.closeSync(); } finally { instance.closeSync(); }
  }
  try {
    await withServer(createAuthenticatedApp({ databasePath: fixture.databasePath }), async (baseUrl) => {
      const metformin = await fetch(`${baseUrl}/api/research/counts/medication?name=metformin`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      const combo = await fetch(`${baseUrl}/api/research/counts/medication?name=metformin%20hydrochloride%20%2B%20lisinopril`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      const ambiguous = await fetch(`${baseUrl}/api/research/counts/medication?name=metformin%20XR`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      assert.deepEqual(await metformin.json(), { patientCount: { count: 11 } });
      assert.deepEqual(await combo.json(), { patientCount: { suppressed: true, reason: 'below_minimum_count' } });
      assert.equal(ambiguous.status, 400);
      assert.deepEqual(await ambiguous.json(), { error: 'Invalid aggregate query.' });
    });
  } finally {
    await fixture.cleanup();
  }
});

test('medication count still suppresses a small distinct-patient result', async () => {
  const fixture = await createMedicationDatabase(9);
  try {
    await withServer(createAuthenticatedApp({ databasePath: fixture.databasePath }), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/research/counts/medication?name=metformin`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      const body = await response.text();
      assert.deepEqual(JSON.parse(body), {
        patientCount: { suppressed: true, reason: 'below_minimum_count' },
      });
      assert.equal(body.includes('9'), false);
    });
  } finally {
    await fixture.cleanup();
  }
});

test('aggregate endpoints reject invalid values and comparison operators safely', async () => {
  const app = createAuthenticatedApp({ query: async () => [12, 10] });
  await withServer(app, async (baseUrl) => {
    for (const pathName of [
      '/api/research/counts/diagnosis?code=not-a-code',
      '/api/research/counts/lab?code=4548-4&operator=drop%20table&value=6&unit=%25',
      '/api/research/counts/lab?code=4548-4&operator=gt&value=not-number&unit=%25',
      '/api/research/counts/lab?code=4548-4&operator=gt&value=6&unit=',
      '/api/research/counts/medication?name=',
    ]) {
      const response = await fetch(`${baseUrl}${pathName}`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'Invalid aggregate query.' });
    }
  });
});

test('new aggregate endpoints suppress distinct counts below ten and redact database errors', async () => {
  const fixture = await createAggregateDatabase();
  try {
    const app = createAuthenticatedApp({ databasePath: fixture.databasePath });
    await withServer(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/research/counts/lab?code=4548-4&operator=gt&value=6.5&unit=%25`, {
        headers: { authorization: `Bearer ${testApiToken}` },
      });
      assert.equal(response.status, 200);
      const body = await response.text();
      assert.deepEqual(JSON.parse(body), {
        patientCount: { suppressed: true, reason: 'below_minimum_count' },
      });
      assert.equal(body.includes('"count"'), false);
    });
  } finally {
    await fixture.cleanup();
  }

  const app = createAuthenticatedApp({ databasePath: path.join(os.tmpdir(), 'missing-aggregate-fixture.duckdb') });
  await withServer(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/research/counts/diagnosis?code=44054006`, {
      headers: { authorization: `Bearer ${testApiToken}` },
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'Aggregate query is temporarily unavailable.' });
  });
});

test('successful API responses contain no synthetic direct-identifier markers', async () => {
  const markers = [
    'synthetic-name-marker',
    'synthetic-domain-separated-marker',
    'synthetic-address-marker',
    'synthetic-national-id-marker',
    'synthetic-license-marker',
    'synthetic-passport-marker',
    'synthetic-encounter-marker',
    'synthetic-payer-marker',
    'synthetic-source-patient-key',
  ];
  const app = createAuthenticatedApp({ query: async () => [12, 10] });
  await withServer(app, async (baseUrl) => {
    const response = await fetchAuthorizedSummary(baseUrl);
    const body = await response.text();
    assert.equal(response.status, 200);
    for (const marker of markers) assert.equal(body.includes(marker), false);
    assert.deepEqual(JSON.parse(body), {
      eligibleAdultsWithType2Diabetes: { count: 12 },
      qualifyingPatients: { count: 10 },
    });
  });
});

test('counts below ten are suppressed without revealing their exact value', async () => {
  const fixture = await createSyntheticDatabase(9);
  try {
    const app = createAuthenticatedApp({ databasePath: fixture.databasePath });
    await withServer(app, async (baseUrl) => {
      const response = await fetchAuthorizedSummary(baseUrl);
      const bodyText = await response.text();
      const body = JSON.parse(bodyText);
      assert.equal(response.status, 200);
      assert.deepEqual(body, {
        eligibleAdultsWithType2Diabetes: { count: 12 },
        qualifyingPatients: { suppressed: true, reason: 'below_minimum_count' },
      });
      assert.equal(bodyText.includes('"count":9'), false);
    });
  } finally {
    await fixture.cleanup();
  }
});

test('every aggregate is suppressed when each count is below ten', async () => {
  const fixture = await createSyntheticDatabase(9, 9);
  try {
    const app = createAuthenticatedApp({ databasePath: fixture.databasePath });
    await withServer(app, async (baseUrl) => {
      const response = await fetchAuthorizedSummary(baseUrl);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        eligibleAdultsWithType2Diabetes: { suppressed: true, reason: 'below_minimum_count' },
        qualifyingPatients: { suppressed: true, reason: 'below_minimum_count' },
      });
    });
  } finally {
    await fixture.cleanup();
  }
});

test('database errors return a generic response without leaking DuckDB details', async () => {
  const missingPath = path.join(os.tmpdir(), `dumroo-missing-${process.pid}.duckdb`);
  const app = createAuthenticatedApp({ databasePath: missingPath });
  await withServer(app, async (baseUrl) => {
    const response = await fetchAuthorizedSummary(baseUrl);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: 'Research summary is temporarily unavailable.',
    });
  });
});

test('API does not echo synthetic direct-identifier markers from query errors', async () => {
  const markers = [
    'synthetic-name-marker',
    'synthetic-domain-separated-marker',
    'synthetic-address-marker',
    'synthetic-national-id-marker',
    'synthetic-license-marker',
    'synthetic-passport-marker',
    'synthetic-encounter-marker',
    'synthetic-payer-marker',
    'synthetic-source-patient-key',
  ];
  for (const marker of markers) {
    const app = createAuthenticatedApp({
      query: async () => {
        throw new Error(marker);
      },
    });
    await withServer(app, async (baseUrl) => {
      const response = await fetchAuthorizedSummary(baseUrl);
      const body = await response.text();
      assert.equal(response.status, 500);
      assert.equal(body.includes(marker), false);
      assert.deepEqual(JSON.parse(body), {
        error: 'Research summary is temporarily unavailable.',
      });
    });
  }
});

test('cleanup failure is generic and does not skip later resource closes', async () => {
  const fixture = await createSyntheticDatabase(10);
  const originalReaderClose = DuckDBResultReader.prototype.closeSync;
  const originalConnectionClose = DuckDBConnection.prototype.closeSync;
  const originalInstanceClose = DuckDBInstance.prototype.closeSync;
  const closeAttempts = { reader: 0, connection: 0, instance: 0 };

  try {
    DuckDBResultReader.prototype.closeSync = function (...args) {
      closeAttempts.reader += 1;
      originalReaderClose.apply(this, args);
      throw new Error('synthetic reader cleanup failure');
    };
    DuckDBConnection.prototype.closeSync = function (...args) {
      closeAttempts.connection += 1;
      return originalConnectionClose.apply(this, args);
    };
    DuckDBInstance.prototype.closeSync = function (...args) {
      closeAttempts.instance += 1;
      return originalInstanceClose.apply(this, args);
    };

    await withServer(createAuthenticatedApp({ databasePath: fixture.databasePath }), async (baseUrl) => {
      const response = await fetchAuthorizedSummary(baseUrl);
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), {
        error: 'Research summary is temporarily unavailable.',
      });
    });
    assert.deepEqual(closeAttempts, { reader: 1, connection: 1, instance: 1 });
  } finally {
    DuckDBResultReader.prototype.closeSync = originalReaderClose;
    DuckDBConnection.prototype.closeSync = originalConnectionClose;
    DuckDBInstance.prototype.closeSync = originalInstanceClose;
    await fixture.cleanup();
  }
});

test('imported index app preserves health and does not bind a server on import', async () => {
  await withServer(importedIndexApp, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  });
});
