import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { RESEARCH_SUMMARY_SQL } from './research-query.mjs';
import { genericIngredientQueryMatch } from './normalization-rules.mjs';

export const DEFAULT_DATABASE_PATH = path.resolve('data/dumroo-sanitized.duckdb');
export const MINIMUM_PUBLISHABLE_COUNT = 10;
export const DEFAULT_SUMMARY_REQUEST_LIMIT = 30;
export const DEFAULT_SUMMARY_REQUEST_WINDOW_MS = 60_000;
const MAX_TRACKED_RATE_LIMIT_CLIENTS = 10_000;

function asSafeCount(value) {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('Invalid aggregate result');
  }
  return count;
}

function suppressSmallCount(count) {
  return count < MINIMUM_PUBLISHABLE_COUNT
    ? { suppressed: true, reason: 'below_minimum_count' }
    : { count };
}

function bearerTokenMatches(authorizationHeader, expectedToken) {
  if (typeof expectedToken !== 'string' || expectedToken.length === 0) return false;
  if (typeof authorizationHeader !== 'string') return false;
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(authorizationHeader);
  if (!match) return false;

  // Compare fixed-length digests so timingSafeEqual does not disclose token
  // length. Never retain or log the request header or supplied token.
  const suppliedDigest = createHash('sha256').update(match[1], 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expectedToken, 'utf8').digest();
  return timingSafeEqual(suppliedDigest, expectedDigest);
}

function createSummaryRateLimiter({ limit, windowMs, now }) {
  const clients = new Map();
  return (clientKey) => {
    const currentTime = now();
    let entry = clients.get(clientKey);
    if (!entry || currentTime - entry.windowStartedAt >= windowMs || currentTime < entry.windowStartedAt) {
      if (clients.size >= MAX_TRACKED_RATE_LIMIT_CLIENTS && !clients.has(clientKey)) {
        for (const [key, candidate] of clients) {
          if (currentTime - candidate.windowStartedAt >= windowMs || currentTime < candidate.windowStartedAt) {
            clients.delete(key);
          }
        }
      }
      if (clients.size >= MAX_TRACKED_RATE_LIMIT_CLIENTS && !clients.has(clientKey)) return false;
      entry = { windowStartedAt: currentTime, count: 0 };
      clients.set(clientKey, entry);
    }

    if (entry.count >= limit) return false;
    entry.count += 1;
    return true;
  };
}

function writeAccessAudit(record) {
  try {
    console.info(JSON.stringify(record));
  } catch {
    // A logging failure must not expose details or change the API response.
  }
}

async function closeResources(reader, connection, instance) {
  let failed = false;
  for (const cleanup of [
    () => reader?.closeSync(),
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

async function querySummary(databasePath) {
  let instance;
  let connection;
  let reader;
  let values;
  let queryFailed = false;

  try {
    // DuckDB's Node API forwards options to DuckDB config; access_mode is the
    // engine's READ_ONLY setting, so an API request cannot create or alter data.
    instance = await DuckDBInstance.create(databasePath, { access_mode: 'READ_ONLY' });
    connection = await instance.connect();
    reader = await connection.runAndReadAll(RESEARCH_SUMMARY_SQL);
    const rows = reader.getRows();
    if (rows.length !== 1 || rows[0].length !== 2) {
      throw new Error('Unexpected aggregate result shape');
    }
    values = [asSafeCount(rows[0][0]), asSafeCount(rows[0][1])];
  } catch {
    queryFailed = true;
  }

  const cleanupSucceeded = await closeResources(reader, connection, instance);
  if (queryFailed || !cleanupSucceeded || !values) {
    throw new Error('Research summary unavailable');
  }
  return values;
}

async function queryDistinctPatients(databasePath, sql, parameters) {
  let instance;
  let connection;
  let reader;
  let count;
  let queryFailed = false;
  try {
    instance = await DuckDBInstance.create(databasePath, { access_mode: 'READ_ONLY' });
    connection = await instance.connect();
    reader = await connection.runAndReadAll(sql, parameters);
    const rows = reader.getRows();
    if (rows.length !== 1 || rows[0].length !== 1) throw new Error('Unexpected count result');
    count = asSafeCount(rows[0][0]);
  } catch {
    queryFailed = true;
  }
  const cleanupSucceeded = await closeResources(reader, connection, instance);
  if (queryFailed || !cleanupSucceeded || count === undefined) {
    throw new Error('Aggregate count unavailable');
  }
  return count;
}

function validateString(value, maxLength = 100) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

export function registerResearchSummaryRoute(app, {
  databasePath = process.env.DUMROO_SANITIZED_DB || DEFAULT_DATABASE_PATH,
  query = querySummary,
  apiToken = process.env.DUMROO_API_TOKEN,
  summaryRequestLimit = DEFAULT_SUMMARY_REQUEST_LIMIT,
  summaryRequestWindowMs = DEFAULT_SUMMARY_REQUEST_WINDOW_MS,
  now = Date.now,
  audit = writeAccessAudit,
} = {}) {
  const validLimit = Number.isSafeInteger(summaryRequestLimit) && summaryRequestLimit > 0
    ? summaryRequestLimit
    : DEFAULT_SUMMARY_REQUEST_LIMIT;
  const validWindow = Number.isSafeInteger(summaryRequestWindowMs) && summaryRequestWindowMs > 0
    ? summaryRequestWindowMs
    : DEFAULT_SUMMARY_REQUEST_WINDOW_MS;
  const allowRequest = createSummaryRateLimiter({ limit: validLimit, windowMs: validWindow, now });
  const recordAccess = (outcome) => {
    try {
      audit({
        event: 'research_summary_access',
        outcome,
        timestamp: new Date().toISOString(),
      });
    } catch {
      // Access-log failures do not reveal request details or break responses.
    }
  };

  const authorizedHandler = (operation, failureMessage = 'Aggregate query is temporarily unavailable.') => async (request, response) => {
    if (typeof apiToken !== 'string' || apiToken.length === 0) {
      recordAccess('unconfigured');
      response.status(503).json({ error: 'Aggregate service is temporarily unavailable.' });
      return;
    }
    if (!bearerTokenMatches(request.get('authorization'), apiToken)) {
      recordAccess('unauthorized');
      response.status(401).json({ error: 'Unauthorized.' });
      return;
    }
    if (!allowRequest(request.socket?.remoteAddress || 'unknown')) {
      recordAccess('rate_limited');
      response.status(429).json({ error: 'Too many requests.' });
      return;
    }
    try {
      await operation(request, response);
      recordAccess(response.statusCode >= 400 ? 'invalid_input' : 'success');
    } catch {
      recordAccess('database_error');
      if (!response.headersSent) response.status(500).json({ error: failureMessage });
    }
  };

  app.get('/api/research/summary', authorizedHandler(async (_request, response) => {
    const [eligibleCount, qualifyingCount] = await query(databasePath);
    response.json({
      eligibleAdultsWithType2Diabetes: suppressSmallCount(eligibleCount),
      qualifyingPatients: suppressSmallCount(qualifyingCount),
    });
  }, 'Research summary is temporarily unavailable.'));

  app.get('/api/research/counts/diagnosis', authorizedHandler(async (request, response) => {
    const code = request.query.code;
    if (!/^[0-9]{1,20}$/.test(String(code ?? ''))) {
      response.status(400).json({ error: 'Invalid aggregate query.' });
      return;
    }
    const count = await queryDistinctPatients(databasePath, `
      SELECT COUNT(DISTINCT PATIENT) FROM conditions WHERE CAST(CODE AS VARCHAR) = $1
    `, [String(code)]);
    response.json({ patientCount: suppressSmallCount(count) });
  }));

  app.get('/api/research/counts/lab', authorizedHandler(async (request, response) => {
    const { code, operator, value, unit } = request.query;
    const operators = { gt: '>', gte: '>=', lt: '<', lte: '<=', eq: '=' };
    const numericValue = typeof value === 'string' ? Number(value) : Number.NaN;
    if (!validateString(code, 40) || !Object.hasOwn(operators, operator)
      || !Number.isFinite(numericValue) || !validateString(unit, 40)) {
      response.status(400).json({ error: 'Invalid aggregate query.' });
      return;
    }
    const count = await queryDistinctPatients(databasePath, `
      SELECT COUNT(DISTINCT PATIENT) FROM observations
      WHERE CAST(CODE AS VARCHAR) = $1 AND trim(CAST(UNITS AS VARCHAR)) = $2
        AND TRY_CAST(trim(CAST(VALUE AS VARCHAR)) AS DOUBLE) ${operators[operator]} $3
    `, [code, unit, numericValue]);
    response.json({ patientCount: suppressSmallCount(count) });
  }));

  app.get('/api/research/counts/medication', authorizedHandler(async (request, response) => {
    const genericName = request.query.name;
    const match = validateString(genericName, 100)
      ? genericIngredientQueryMatch(genericName)
      : null;
    if (!match) {
      response.status(400).json({ error: 'Invalid aggregate query.' });
      return;
    }
    let sql;
    let parameters;
    if (match.kind === 'combination') {
      sql = `
        SELECT COUNT(DISTINCT PATIENT) FROM medications
        WHERE lower(trim(CAST(GENERIC_NAME AS VARCHAR))) = $1
          AND GENERIC_NAME_STATUS = 'mapped'
      `;
      parameters = match.names;
    } else {
      const placeholders = match.names.map((_name, index) => `$${index + 1}`).join(', ');
      sql = `
        SELECT COUNT(DISTINCT PATIENT) FROM medications
        WHERE GENERIC_NAME_STATUS = 'mapped'
          AND EXISTS (
            SELECT 1
            FROM unnest(string_split(CAST(GENERIC_NAME AS VARCHAR), ' + ')) AS component(ingredient)
            WHERE lower(trim(component.ingredient)) IN (${placeholders})
          )
      `;
      parameters = match.names;
    }
    const count = await queryDistinctPatients(databasePath, sql, parameters);
    response.json({ patientCount: suppressSmallCount(count) });
  }));
  return app;
}

export function createApp(options = {}) {
  const app = express();
  app.get('/health', (_request, response) => {
    response.json({ status: 'ok' });
  });
  registerResearchSummaryRoute(app, options);
  return app;
}
