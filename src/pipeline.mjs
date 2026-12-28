import { spawn } from 'node:child_process';
import { lstat, mkdtemp, mkdir, readFile, readdir, rm, rmdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DuckDBInstance } from '@duckdb/node-api';
import { RESEARCH_SUMMARY_SQL } from './research-query.mjs';

const requiredCsvFiles = [
  'patients.csv',
  'conditions.csv',
  'medications.csv',
  'observations.csv',
];
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDirectory = path.join(projectRoot, 'src');
const defaultOutputRoot = path.join(projectRoot, 'data', 'pipeline-runs');

class PipelineError extends Error {}
class RawCleanupError extends PipelineError {}

function usage() {
  return [
    'Usage: node src/pipeline.mjs <input-data-directory> [output-root]',
    `Default output root: ${path.relative(projectRoot, defaultOutputRoot)}`,
    'Each run receives a new output directory; existing files are not overwritten.',
  ].join('\n');
}

async function validateInputDirectory(inputDirectory) {
  let directoryInfo;
  try {
    directoryInfo = await stat(inputDirectory);
  } catch {
    throw new PipelineError('Input data directory is missing or inaccessible.');
  }
  if (!directoryInfo.isDirectory()) {
    throw new PipelineError('Input data path is not a directory.');
  }

  for (const fileName of requiredCsvFiles) {
    try {
      const fileInfo = await stat(path.join(inputDirectory, fileName));
      if (!fileInfo.isFile()) throw new Error('not a file');
    } catch {
      throw new PipelineError(`Input data directory must contain a regular ${fileName} file.`);
    }
  }
}

function ensureOutputIsOutsideInput(inputDirectory, outputRoot) {
  const relative = path.relative(inputDirectory, outputRoot);
  if (
    relative === ''
    || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  ) {
    throw new PipelineError('Output root must be outside the input data directory.');
  }
}

function executeNodeScript(scriptPath, args, environment) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [scriptPath, ...args], {
        cwd: projectRoot,
        env: environment,
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve({ code: 1 });
      return;
    }
    child.once('error', () => resolve({ code: 1 }));
    child.once('close', (code) => resolve({ code: code ?? 1 }));
  });
}

async function runStage(executeStage, scriptName, args, environment) {
  let result;
  try {
    result = await executeStage(path.join(sourceDirectory, scriptName), args, environment);
  } catch {
    result = { code: 1 };
  }
  if (result?.code !== 0) {
    throw new PipelineError(`${scriptName} failed; stage diagnostics were withheld.`);
  }
}

async function queryResearchSummary(databasePath) {
  let instance;
  let connection;
  let reader;
  let counts;
  try {
    instance = await DuckDBInstance.create(databasePath, { access_mode: 'READ_ONLY' });
    connection = await instance.connect();
    reader = await connection.runAndReadAll(RESEARCH_SUMMARY_SQL);
    const rows = reader.getRows();
    if (rows.length !== 1 || rows[0].length !== 2) {
      throw new Error('Invalid result');
    }
    counts = rows[0].map(Number);
    if (counts.some((count) => !Number.isSafeInteger(count) || count < 0)) {
      throw new Error('Invalid count');
    }
  } catch {
    throw new PipelineError('Research query failed; database diagnostics were withheld.');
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
    if (cleanupFailed) {
      throw new PipelineError('Research query resource cleanup failed.');
    }
  }
  return counts;
}

async function requireSafeIngestionAudit(runDirectory) {
  const prefix = 'dumroo-clinical.duckdb.audit.';
  const matches = (await readdir(runDirectory)).filter((name) =>
    name.startsWith(prefix) && name.endsWith('.json'),
  );
  if (matches.length !== 1) {
    throw new PipelineError('Required aggregate audit report is missing or ambiguous.');
  }
  const auditPath = path.join(runDirectory, matches[0]);
  let info;
  try {
    info = await lstat(auditPath);
  } catch {
    throw new PipelineError('Required aggregate audit report could not be verified.');
  }
  if (!info.isFile() || info.size > 1_000_000) {
    throw new PipelineError('Required aggregate audit report has an invalid file type or size.');
  }

  let report;
  try {
    report = JSON.parse(await readFile(auditPath, 'utf8'));
  } catch {
    throw new PipelineError('Required aggregate audit report is unreadable.');
  }
  const topLevelKeys = ['schemaVersion', 'runId', 'runStatus', 'normalizationRuleVersion', 'entries'];
  const tables = new Set(['patients', 'conditions', 'medications', 'observations', 'pipeline', 'unknown']);
  const statuses = new Set([
    'failed', 'reported', 'retained', 'passed', 'normalization_incomplete', 'retained_unconverted',
    'source', 'accepted', 'removed', 'rejected',
  ]);
  const reportIsObject = Boolean(report && typeof report === 'object' && !Array.isArray(report));
  const entriesAreSafe = reportIsObject && Array.isArray(report.entries) && report.entries.every((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const keys = Object.keys(entry).sort();
    const expectedKeys = Object.hasOwn(entry, 'countNote')
      ? ['count', 'countNote', 'reasonCode', 'status', 'table']
      : ['count', 'reasonCode', 'status', 'table'];
    if (keys.join('|') !== expectedKeys.join('|')) return false;
    return tables.has(entry.table)
      && typeof entry.reasonCode === 'string'
      && /^[A-Z0-9_]+$/.test(entry.reasonCode)
      && statuses.has(entry.status)
      && (entry.count === null || (Number.isSafeInteger(entry.count) && entry.count >= 0))
      && (entry.countNote === undefined
        || (typeof entry.countNote === 'string' && entry.countNote.length <= 200
          && /^[A-Za-z0-9 .,;'-]*$/.test(entry.countNote)));
  });
  if (
    !reportIsObject
    || Object.keys(report).sort().join('|') !== topLevelKeys.slice().sort().join('|')
    || report.schemaVersion !== 1
    || !/^[0-9a-f-]{36}$/i.test(report.runId)
    || report.runStatus !== 'success'
    || typeof report.normalizationRuleVersion !== 'string'
    || !/^[a-z0-9-]{1,80}$/.test(report.normalizationRuleVersion)
    || !entriesAreSafe
  ) {
    throw new PipelineError('Required aggregate audit report failed privacy or status validation.');
  }
  for (const tableName of ['patients', 'conditions', 'medications', 'observations']) {
    const tableEntries = report.entries.filter((entry) => entry.table === tableName);
    const exactlyOneCount = (reasonCode) => {
      const matches = tableEntries.filter((entry) => entry.reasonCode === reasonCode);
      return matches.length === 1 ? matches[0].count : null;
    };
    const source = exactlyOneCount('ROWS_SOURCE');
    const accepted = exactlyOneCount('ROWS_ACCEPTED');
    const duplicateRemoved = exactlyOneCount('EXACT_FULL_ROW_DUPLICATE_REMOVED');
    const rejected = tableEntries
      .filter((entry) => entry.status === 'rejected')
      .reduce((sum, entry) => sum + entry.count, 0);
    if (![source, accepted, duplicateRemoved].every(Number.isSafeInteger)
      || source !== accepted + duplicateRemoved + rejected) {
      throw new PipelineError('Required aggregate audit row accounting did not reconcile.');
    }
  }
  return auditPath;
}

async function unlinkRegularFileIfPresent(filePath) {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (!info.isFile()) throw new Error('Unexpected artifact type');
  await unlink(filePath);
}

async function removeRawDatabaseArtifacts(runDirectory, rawDatabasePath) {
  const rawBaseName = path.basename(rawDatabasePath);
  const rawInfo = await lstat(rawDatabasePath);
  if (!rawInfo.isFile()) throw new Error('Raw database is not a regular file');
  await unlink(rawDatabasePath);
  for (const suffix of ['.wal', '.tmp', '.tmp.wal']) {
    await unlinkRegularFileIfPresent(`${rawDatabasePath}${suffix}`);
  }

  const remaining = await readdir(runDirectory);
  const unexpectedRawArtifacts = remaining.filter((name) =>
    (name === rawBaseName || name.startsWith(`${rawBaseName}.`))
    && !/^dumroo-clinical\.duckdb\.audit\.[0-9a-f-]+\.json$/i.test(name),
  );
  if (unexpectedRawArtifacts.length > 0) {
    throw new Error('Raw database artifacts remain');
  }
  try {
    await lstat(rawDatabasePath);
    throw new Error('Raw database remains');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

async function cleanupFailedRun(runDirectory) {
  const rawBaseName = 'dumroo-clinical.duckdb';
  const sanitizedBaseName = 'dumroo-sanitized.duckdb';
  const entries = await readdir(runDirectory, { withFileTypes: true });
  let cleanupFailed = false;

  for (const entry of entries) {
    const name = entry.name;
    const isAudit = name.startsWith(`${rawBaseName}.audit.`) && name.endsWith('.json');
    const isKnownFile = name === rawBaseName
      || name === sanitizedBaseName
      || isAudit
      || [
        `${rawBaseName}.wal`, `${rawBaseName}.tmp`, `${rawBaseName}.tmp.wal`,
        `${sanitizedBaseName}.wal`, `${sanitizedBaseName}.tmp`, `${sanitizedBaseName}.tmp.wal`,
      ].includes(name);
    const isOwnedTempDirectory = entry.isDirectory()
      && (name.startsWith(`.${rawBaseName}-ingest-`)
        || name.startsWith(`.${sanitizedBaseName}-pseudonymize-`));

    if (isKnownFile && (entry.isFile() || entry.isSymbolicLink())) {
      try {
        await unlink(path.join(runDirectory, name));
      } catch {
        cleanupFailed = true;
      }
    } else if (isOwnedTempDirectory) {
      try {
        await rm(path.join(runDirectory, name), { recursive: true, force: false });
      } catch {
        cleanupFailed = true;
      }
    } else {
      cleanupFailed = true;
    }
  }
  if (cleanupFailed) throw new Error('Run cleanup could not be confirmed');
  await rmdir(runDirectory);
}

export async function runPipeline(inputPath, {
  outputRoot = defaultOutputRoot,
  executeStage = executeNodeScript,
  environment = process.env,
  removeRawArtifacts = removeRawDatabaseArtifacts,
} = {}) {
  if (!inputPath) throw new PipelineError('An input data directory is required.');
  const inputDirectory = path.resolve(inputPath);
  const resolvedOutputRoot = path.resolve(outputRoot);
  await validateInputDirectory(inputDirectory);
  ensureOutputIsOutsideInput(inputDirectory, resolvedOutputRoot);

  try {
    await mkdir(resolvedOutputRoot, { recursive: true });
    const rootInfo = await stat(resolvedOutputRoot);
    if (!rootInfo.isDirectory()) throw new Error('not a directory');
  } catch {
    throw new PipelineError('Output root is not a writable directory.');
  }

  let runDirectory;
  try {
    runDirectory = await mkdtemp(path.join(resolvedOutputRoot, 'run-'));
  } catch {
    throw new PipelineError('Could not create a unique output directory.');
  }

  const rawDatabasePath = path.join(runDirectory, 'dumroo-clinical.duckdb');
  const sanitizedDatabasePath = path.join(runDirectory, 'dumroo-sanitized.duckdb');
  let keepRunDirectoryForManualCleanup = false;
  try {
    await runStage(executeStage, 'ingest.mjs', [inputDirectory, rawDatabasePath], environment);
    const auditReportPath = await requireSafeIngestionAudit(runDirectory);
    await runStage(executeStage, 'pseudonymize.mjs', [rawDatabasePath, sanitizedDatabasePath], environment);
    const [eligibleCount, qualifyingCount] = await queryResearchSummary(sanitizedDatabasePath);
    await runStage(executeStage, 'validate-research-query.mjs', [sanitizedDatabasePath], environment);
    try {
      await removeRawArtifacts(runDirectory, rawDatabasePath);
    } catch {
      keepRunDirectoryForManualCleanup = true;
      throw new RawCleanupError(
        `Raw database cleanup could not be confirmed. The output directory remains at ${runDirectory} for manual review.`,
      );
    }
    return {
      status: 'SUCCESS',
      outputDirectory: runDirectory,
      stages: {
        ingestion: 'passed',
        pseudonymization: 'passed',
        researchQuery: 'passed',
        validation: 'passed',
      },
      researchSummary: {
        eligibleAdultsWithType2Diabetes: eligibleCount,
        qualifyingPatients: qualifyingCount,
      },
      databases: {
        sanitized: sanitizedDatabasePath,
      },
      auditReportPath,
    };
  } catch (error) {
    if (keepRunDirectoryForManualCleanup) throw error;
    let cleanupFailed = false;
    try {
      await cleanupFailedRun(runDirectory);
    } catch {
      cleanupFailed = true;
    }
    const message = error instanceof PipelineError
      ? error.message
      : 'Pipeline failed; stage diagnostics were withheld.';
    throw new PipelineError(cleanupFailed
      ? `${message} Invocation-owned output cleanup failed.`
      : message);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage());
    return;
  }
  if (args.length < 1 || args.length > 2) {
    throw new PipelineError(usage());
  }
  const result = await runPipeline(args[0], {
    ...(args[1] ? { outputRoot: args[1] } : {}),
  });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof PipelineError ? error.message : 'Pipeline failed safely.');
    process.exitCode = 1;
  }
}
