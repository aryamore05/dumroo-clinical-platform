# Dumroo Mini Clinical Data Platform

A Node.js ES module project for Dumroo Hackathon 2026, Problem 3 — Healthcare. This project implements a reusable, privacy-conscious pipeline that transforms four clinical CSV files into a sanitized DuckDB database and answers a validated aggregate research question.

Source CSVs, generated databases, audit sidecars, and local secrets stay outside version control under `data/` or another local-only location.

## Research question

Count patients who were aged 18 or older on their earliest metformin medication START date, had type 2 diabetes (SNOMED CT `44054006`), and had at least one HbA1c observation (LOINC `4548-4`) strictly greater than 5.7%, with units `%`, on a strictly later source calendar day.

Rules:

- Age is calculated on the earliest metformin medication START date.
- A type 2 diabetes diagnosis may occur on any date.
- HbA1c must use LOINC `4548-4`, units `%`, and a value strictly greater than 5.7.
- The observation date must be strictly later than the earliest metformin date.
- Dates use the calendar dates written in the source; timestamps are not shifted between time zones.
- The local research query and summary API use the shared research SQL.
- An independent validator checks distinct-patient counts and reconciles the aggregate results.

## Results

The recorded successful pipeline run reported:

| Metric | Result |
|---|---:|
| Eligible adults with type 2 diabetes | 215 |
| Qualifying patients | 66 |
| Distinct qualifying patients | 66 |
| Eligible patients who did not qualify | 149 |

The read-only summary API also returned 215 eligible patients and 66 qualifying patients during verification.

These counts are derived from the project dataset, not hard-coded as the API's answer. For a new run, use the output and audit report produced by that run.

## Architecture

```text
Four CSV inputs
      |
      v
Strict ingestion and data-quality checks
      |
      +------> Aggregate JSON audit sidecar
      |                 |
      |          Reconciliation checks
      |
      v
Ingestion DuckDB
      |
      v
Pseudonymization
      |
      v
Sanitized DuckDB
      |
      +--------------------+
      |                    |
      v                    v
Shared research SQL    Authenticated aggregate API
      |
      v
Independent validation
```

The one-command pipeline runs ingestion, pseudonymization, the research query, and independent validation in order. It stops if a required stage fails.

## Requirements and setup

Use a supported Node.js release compatible with the dependencies declared in `package.json`.

Install dependencies:

```powershell
npm install
```

Place these four files in `data/coherent-clinical-data-csv/`:

- `patients.csv`
- `conditions.csv`
- `medications.csv`
- `observations.csv`

The pipeline accepts another input directory with the same compatible four-file layout.

## Inspect the input

```powershell
node src/inspect.mjs
```

The inspection script reports schema and aggregate metadata without printing raw patient rows.

## Ingestion and data quality

Run ingestion with the default paths:

```powershell
node src/ingest.mjs
```

Or provide an input directory and a new output database path:

```powershell
node src/ingest.mjs data/coherent-clinical-data-csv data/dumroo-clinical.duckdb
```

Defaults:

- Input: `data/coherent-clinical-data-csv/`
- Output: `data/dumroo-clinical.duckdb`

Ingestion:

- Reads configured date columns as text, validates the written `YYYY-MM-DD` prefix, and stores valid dates as DuckDB `DATE` values.
- Does not shift timestamps to UTC or local time.
- Keeps empty dates missing.
- Preserves `observations.VALUE` as text so the research SQL can safely trim and parse numeric measurements.
- Rejects rows with missing or whitespace-only required patient keys, invalid nonempty dates, or child patient references absent from the accepted patient table.
- Compares nonblank keys byte-for-byte as parsed; it does not trim keys into matches.
- Removes exact duplicates by comparing all parsed original columns before date or unit normalization.
- Retains one copy of an exact duplicate but keeps rows that only become equal after normalization.
- Counts and retains other blank fields.
- Does not treat literal `NULL` or `N/A` strings as null values.

The current reader does not expose a verified stable physical source row number, so optional source row references are omitted.

### Aggregate audit reports

An ingestion run that reaches database initialization writes a uniquely named, exclusive-create JSON sidecar next to the requested output database:

`<database-name>.audit.<run-id>.json`

The report contains aggregate counts only.

For each table, ingestion checks:

`ROWS_SOURCE = EXACT_FULL_ROW_DUPLICATE_REMOVED + sum(REJECTED_*) + ROWS_ACCEPTED`

Missing optional-field counts and normalization statistics are descriptive; they are not added to the row-reconciliation equation.

File-parsing or schema failures stop ingestion. If a file cannot be reliably processed, the program does not claim an exact rejected-row count. Audit-write failures are reported and do not overwrite existing sidecars.

The one-command pipeline requires exactly one valid successful sidecar before proceeding. A missing, invalid, or failed report causes the pipeline to fail and triggers cleanup of that run's recognized artifacts.

Standalone ingestion may have published its database before a sidecar-writing failure. In that case, it still exits with failure and does not print success.

### Previously reported date-format preflight

A read-only preflight previously found no malformed or unrecognized values in the seven configured date columns:

| Column | Reported format counts |
|---|---|
| `patients.BIRTHDATE` | 3,539 date-only |
| `patients.DEATHDATE` | 2,000 blank; 1,539 date-only |
| `conditions.START` | 35,874 date-only |
| `conditions.STOP` | 22,007 blank; 13,867 date-only |
| `medications.START` | 371,210 timestamps |
| `medications.STOP` | 11,819 blank; 359,391 timestamps |
| `observations.DATE` | 1,480,409 timestamps |

These figures are from the preflight, not an ingestion run using the current audit implementation. For current duplicate, blank, unit, and unmapped-name statistics, consult the sidecar generated by the specific run being reported.

## Medication normalization

The ingestion database contains derived `GENERIC_NAME` and `GENERIC_NAME_STATUS` columns.

A conservative, case-insensitive whole-phrase allowlist recognizes explicit generic ingredient names found in the supplied synthetic descriptions, including metformin.

- Recognized names are lowercased.
- Explicit salt and formulation qualifiers are preserved.
- Bracketed brand labels are ignored.
- Combinations are mapped only when components are separated by a spaced `+` or `/` and every component matches exactly one allowlisted phrase.
- An unrecognized or ambiguous component leaves the entire description unmapped.
- Formulation slashes such as `MG/ML` are not ingredient separators.
- Brand-only, product-code-only, and ambiguous descriptions remain unmapped.
- Ingredients are not inferred from product codes or brands.

This is not a full RxNorm crosswalk, and the allowlist is incomplete. Unrecognized descriptions remain unmapped rather than being guessed.

The medication count endpoint accepts exact allowlisted generic ingredient phrases. It matches whole normalized ingredients rather than arbitrary substrings.

A recognized salt form can match a shorter generic name only when the unsalted name is also allowlisted. For example, `metformin` can match `metformin hydrochloride` when both are recognized.

Combination-name queries require the complete normalized combination. Ingredient queries can match that ingredient as a component.

## Observation and unit normalization

Original observation `VALUE` and `UNITS` are retained alongside:

- `CANONICAL_VALUE`
- `CANONICAL_UNIT`
- `UNIT_NORMALIZATION_STATUS`

The implemented code-specific rules include:

- LOINC `10834-0` (globulin): `g/L` converts to `g/dL` by dividing the numeric value by 10.
- `g/dL` is accepted for `10834-0`, `1751-7`, `2885-2`, `718-7`, and `786-4`.
- `U/L` and `[iU]/L` normalize to `U/L` without changing the value only for codes `1742-6`, `1920-8`, and `6768-6`.
- Code `33914-3` accepts `mL/min/{1.73_m2}`. Its `mL/min` values remain incompatible because absolute and body-surface-area-indexed rates cannot be converted without additional information.
- HbA1c `4548-4` is canonical only when its unit is `%`.
- Other code/unit pairs remain unmapped unless a specific rule supports them.

Missing, incompatible, unmapped, and failed conversions are counted separately.

The research SQL remains unchanged and uses original HbA1c `%` values. The lab count API also filters original `VALUE` and `UNITS`, not the derived canonical fields. This is a known limitation.

## Pseudonymization and privacy

Pseudonymization reads the source database read-only and writes a separate sanitized database.

Configure `DUMROO_PSEUDONYM_KEY` in the local process environment. It must contain exactly 64 hexadecimal characters representing 32 bytes.

Keep this key in a local secret store or protected process environment. Never put it in source control, this README, `AI_LOG.md`, test fixtures, recordings, or submission materials.

The same key produces stable pseudonyms; a different key produces different pseudonyms.

The implementation uses:

- The existing deterministic keyed HMAC-SHA-256 algorithm and namespace for patient IDs and child-table patient references, preserving joins.
- A second keyed HMAC with a domain specific to the identifier type or field for retained direct identifiers.
- The same `ENCOUNTER` domain across conditions, medications, and observations so shared encounter keys receive consistent surrogates.

Identifier fields are read as text to preserve leading zeros in numeric-looking identifiers. Null and blank values remain missing. The key is not logged, and no source-to-surrogate mapping file is saved.

### Sanitized projection

The sanitized database retains HMAC surrogates for fields including:

- Patient identifiers: `SSN`, `DRIVERS`, `PASSPORT`
- Name fields: `PREFIX`, `FIRST`, `LAST`, `SUFFIX`, `MAIDEN`
- Birthplace and location fields: `BIRTHPLACE`, `ADDRESS`, `CITY`, `STATE`, `COUNTY`, `ZIP`, `LAT`, `LON`
- Child-table `ENCOUNTER` fields
- Medication `PAYER`

These surrogates are opaque tokens, not realistic personal details.

Unneeded demographic and financial fields remain omitted, including `DEATHDATE`, `MARITAL`, `RACE`, `ETHNICITY`, `GENDER`, `HEALTHCARE_EXPENSES`, and `HEALTHCARE_COVERAGE`.

`BIRTHDATE` is retained to calculate age on the earliest metformin date. It is sensitive clinical information and must remain local with restricted access.

No raw source patient key or direct-identifier value is retained in the sanitized projection.

Existing databases are not updated in place. A sanitized database created before the direct-identifier changes may have an earlier projection. Generate a fresh sanitized output using the current pipeline when the schema has changed.

Pseudonymization reports aggregate row and key-integrity checks and rejects orphan references from child tables before publication. It does not silently remove those records or alter the source database. The output path must not already exist.

Run pseudonymization directly:

```powershell
node src/pseudonymize.mjs
```

Defaults:

- Input: `data/dumroo-clinical.duckdb`
- Output: `data/dumroo-sanitized.duckdb`

Or specify paths:

```powershell
node src/pseudonymize.mjs <input-database-path> <new-output-database-path>
```

## Run the complete pipeline

Set `DUMROO_PSEUDONYM_KEY` in the local process environment before running.

```powershell
node src/pipeline.mjs data/coherent-clinical-data-csv
```

To specify another compatible input directory and an optional output root:

```powershell
node src/pipeline.mjs <input-data-directory> [output-root]
```

Each run creates a unique output directory under `data/pipeline-runs/` by default.

The runner executes ingestion, pseudonymization, the shared research SQL, and independent validation in order. It stops at the first failed stage.

On success, it prints stage status, aggregate research counts, and generated output paths. It does not print patient-level records.

After all stages pass, the runner removes that run's raw ingestion database and its database sidecars, retaining the sanitized database and aggregate ingestion audit sidecar.

On failure, it removes known artifacts belonging to that run only. If cleanup cannot be confirmed, it reports failure and leaves the run directory for manual review.

Existing CSVs and databases are not overwritten or deleted. A raw database created during earlier manual ingestion is outside the runner's ownership and is not automatically removed.

## Verify the database

```powershell
node src/verify-db.mjs
```

The verification script opens the database read-only and reports table counts.

## Research query and independent validation

Run the shared query and validator against the default sanitized database:

```powershell
node src/run-research-query.mjs
node src/validate-research-query.mjs
```

The recorded project dataset result is 215 eligible adults with type 2 diabetes, 66 qualifying patients, 66 distinct qualifying patients, and 149 eligible patients who did not qualify.

The query derives its result from clinical records rather than hard-coding patient IDs or the answer into the API.

The standalone validator with no path checks the recorded project counts. When supplied an explicit database path, it performs data-independent count reconciliation.

## HTTP API

Start the server:

```powershell
npm start
```

The default port is `3000`. Set `PORT` to use another port.

The application can be imported in tests without starting a listening server.

### Endpoints

| Endpoint | Behavior |
|---|---|
| `GET /health` | Public health check returning `{"status":"ok"}`. |
| `GET /api/research/summary` | Bearer-protected fixed research query returning aggregate counts only. |
| `GET /api/research/counts/diagnosis?code=...` | Returns a suppressed distinct-patient aggregate for a diagnosis code. |
| `GET /api/research/counts/lab?code=...&operator=...&value=...&unit=...` | Returns a suppressed distinct-patient aggregate for a validated lab comparison with an explicit unit. |
| `GET /api/research/counts/medication?name=...` | Returns a suppressed distinct-patient aggregate for an allowlisted normalized ingredient. |

Supported lab comparison operators are `gt`, `gte`, `lt`, `lte`, and `eq`.

### API configuration and safeguards

Set `DUMROO_API_TOKEN` to a high-entropy secret in the server process environment. Send it in the request header:

`Authorization: Bearer <token>`

Never commit or record the token.

Missing or invalid credentials receive a generic unauthorized response. If the token is not configured, protected endpoints fail closed with a generic service-unavailable response. `/health` remains public.

Set `DUMROO_SANITIZED_DB` to use another sanitized database file. The repository default may point to an older database, so use a fresh compatible pipeline output when the schema has changed.

The medication count route requires the current medication-normalized schema with `GENERIC_NAME` and `GENERIC_NAME_STATUS`. Older databases are not migrated automatically.

Every aggregate count route suppresses counts below 10. A suppressed count is returned as:

```json
{
  "suppressed": true,
  "reason": "below_minimum_count"
}
```

The exact count is omitted. Database and query failures return a generic error without DuckDB error text or database paths.

Authenticated summary requests are limited to 30 requests per remote client address per 60-second in-memory window. Access auditing records a timestamp and a fixed outcome category, such as `success`, `unauthorized`, `rate_limited`, `database_error`, or `unconfigured`. It does not record client addresses, tokens, or query details.

The limiter uses the socket peer address and ignores forwarded-address headers. It is process-local, resets on restart, and may treat users behind the same proxy as one client.

The API returns no patient-level records. Aggregate routes validate inputs and use parameterized values, with only an allowlist of comparison operators.

### Disclosure-risk limitations

Suppressing counts below 10 does not prevent every inference attack. Two permitted aggregate totals can sometimes be subtracted to reveal a small group's result.

The API does not implement query-history overlap detection or comprehensive protection against repeated and overlapping-query inference. Stronger deployment access governance, durable rate limiting, access review, and additional inference controls remain future work.

The local CLI scripts print aggregate results without the API's suppression wrapper. Use them only for the known local project dataset; applying equivalent suppression to generalized CLI use remains future hardening.

## Tests

Run the full test suite:

```powershell
npm test
```

Run the research summary endpoint tests:

```powershell
node --test tests/research-summary.test.js
```

Run adversarial data-quality tests:

```powershell
node --test tests/adversarial-data-quality.test.js
```

The latest reported full test-suite run passed 55 tests with zero failures. Synthetic tests cover:

- Aggregate results and suppression below 10
- Authentication, request limits, and safe access-audit records
- Generic database errors, health checks, and importing the API without starting a listener
- Exact medication matching, supported aliases, combinations, ambiguous descriptions, and distinct-patient counts
- Malformed dates, missing keys, orphan references, and duplicate removal
- Source-row reconciliation and required-column failures
- Wrong-unit HbA1c handling
- Stable patient pseudonyms, domain separation, and shared encounter consistency
- Raw database cleanup, failure cleanup, and preservation of unrelated files
- Code-specific unit conversion, incompatible units, and unmapped values

Synthetic tests exercise pipeline stages using temporary CSVs and databases. They do not replace full-data validation.

## Demo

A short demo video accompanies the submission.

Suggested demo sequence:

1. Run `node src/validate-research-query.mjs` to show the available independent aggregate validation.
2. Configure `DUMROO_API_TOKEN` locally and start the API with `npm start`.
3. In a second PowerShell terminal, call the summary endpoint:

   ```powershell
   Invoke-RestMethod `
     -Headers @{ Authorization = "Bearer $env:DUMROO_API_TOKEN" } `
     "http://127.0.0.1:3000/api/research/summary" |
     ConvertTo-Json -Depth 4
   ```

4. Run the synthetic adversarial tests:

   ```powershell
   node --test tests/adversarial-data-quality.test.js
   ```

Do not display the API token, pseudonymization key, raw patient rows, or database contents in the recording.

For a fresh compatible input folder, run `node src/pipeline.mjs <input-data-directory>` after configuring the pseudonymization key locally.

Selected temporary tests substitute an exclusive file copy for the final publication operation because native hard-link creation was denied in the Windows test environment. Native Windows hard-link publication behavior remains unverified.

## Implemented features and remaining limitations

### Implemented

- Schema inspection and four-file CSV ingestion
- Written-date-prefix parsing without timezone shifting
- Row-level exclusion of invalid dates, missing required keys, and unknown patient references
- Exact source-row duplicate removal before normalization
- Aggregate JSON audit sidecars with row reconciliation
- Documented code-specific laboratory unit normalization
- Stable keyed HMAC patient pseudonyms and domain-separated direct-identifier surrogates
- Separate sanitized database generation
- One-command pipeline for compatible input directories
- Shared research SQL and independent validation
- Authenticated aggregate API, count suppression, request limits, and fixed-outcome auditing
- Synthetic regression and adversarial tests

### Remaining limitations

- Generic medication mapping uses a conservative text allowlist rather than a pinned RxNorm crosswalk.
- Many laboratory code/unit pairs remain unmapped pending authoritative code-specific definitions.
- The lab aggregate endpoint uses original values and units rather than canonicalized fields.
- Strict file-parsing and schema failures stop the run; exact rejected-row accounting is not claimed when a file cannot be processed reliably.
- CLI aggregate outputs do not apply the API's small-count suppression wrapper.
- Rate limiting is process-local and is not a replacement for deployment-level controls.
- Overlapping-query disclosure detection is not implemented.
- Native Windows hard-link publication remains unverified.
- A web UI and date-shifting bonus were not implemented.

## Reproducibility and safe handling

- Use only authorized, compatible input data.
- Keep source CSVs, generated databases, audit files, and secrets local.
- Keep `DUMROO_PSEUDONYM_KEY` and `DUMROO_API_TOKEN` out of source control.
- Use a fresh output path for each run.
- Check the audit sidecar generated by the exact run being reported.
- Do not claim a feature, test, or real-data run was verified unless the corresponding implementation or execution evidence exists.
