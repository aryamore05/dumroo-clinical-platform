import { stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { DuckDBInstance } from '@duckdb/node-api';

const databasePath = path.resolve('data/dumroo-clinical.duckdb');
const tableNames = ['patients', 'conditions', 'medications', 'observations'];

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`;
}

function safeErrorType(error) {
  return error?.name || 'DatabaseError';
}

async function countRows(connection, tableName) {
  const reader = await connection.runAndReadAll(
    `SELECT COUNT(*) FROM ${quoteIdentifier(tableName)}`,
  );
  try {
    const rows = reader.getRows();
    if (!rows.length || rows[0][0] === undefined || rows[0][0] === null) {
      throw new Error('Count query returned no result.');
    }
    return String(rows[0][0]);
  } finally {
    reader.closeSync();
  }
}

async function main() {
  const results = new Map(tableNames.map((name) => [name, 'unavailable']));
  const failures = [];
  let instance;
  let connection;

  try {
    let databaseInfo;
    try {
      databaseInfo = await stat(databasePath);
    } catch {
      throw new Error('Database file is missing or inaccessible.');
    }
    if (!databaseInfo.isFile()) {
      throw new Error('Database path is not a regular file.');
    }

    // Read-only mode prevents this check from creating or changing the database.
    instance = await DuckDBInstance.create(databasePath, { access_mode: 'READ_ONLY' });
    connection = await instance.connect();

    for (const tableName of tableNames) {
      try {
        results.set(tableName, await countRows(connection, tableName));
      } catch (error) {
        failures.push(`${tableName} count query failed (${safeErrorType(error)})`);
      }
    }
  } catch (error) {
    failures.push(`Database open or validation failed (${safeErrorType(error)})`);
  } finally {
    if (connection) {
      try {
        connection.closeSync();
      } catch (error) {
        failures.push(`connection cleanup failed (${safeErrorType(error)})`);
      }
    }
    if (instance) {
      try {
        instance.closeSync();
      } catch (error) {
        failures.push(`database cleanup failed (${safeErrorType(error)})`);
      }
    }
  }

  console.log(`Database path: ${databasePath}`);
  for (const tableName of tableNames) {
    const rowCount = results.get(tableName);
    console.log(`${tableName}: ${rowCount === 'unavailable' ? rowCount : `${rowCount} rows`}`);
  }

  if (failures.length > 0) {
    console.log(`Status: FAILED (${failures.join('; ')})`);
    process.exitCode = 1;
  } else {
    console.log('Status: SUCCESS');
  }
}

await main();
