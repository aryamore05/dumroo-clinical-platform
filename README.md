# Dumroo Mini Clinical Data Platform

A Node.js ES module project for Dumroo Hackathon 2026 Problem 3. The source dataset and generated DuckDB files stay local under `data/`, which is excluded from Git.

## Research question

Count patients who were at least 18 on their first metformin date, had type 2 diabetes (SNOMED `44054006`), and had at least one later-calendar-day HbA1c result (LOINC `4548-4`) greater than 5.7 with units `%`. The SQL is shared by the local research query and the API. The independent validator checks that qualifying patients are distinct and that the counts reconcile.

## Setup and local data

Use a supported Node.js release and install the dependencies declared by `package.json`:

```powershell
npm install
```

Place these four files in `data/coherent-clinical-data-csv/`:

- `patients.csv`
- `conditions.csv`
- `medications.csv`
- `observations.csv`

The inspection script reports schema and aggregate metadata only:

```powershell
node src/inspect.mjs
```

## Build the databases

Ingestion strictly parses the four CSVs and writes a new local database. It refuses to overwrite an existing output file. Configured date columns are read as text, checked for a valid written `YYYY-MM-DD` prefix, and stored as DuckDB `DATE`; timestamps are not shifted to UTC or local time. Empty date fields remain missing. Non-date columns keep DuckDB's inferred types except `observations.VALUE`, which stays text so the unchanged research SQL can safely trim and parse numeric measurements.

Missing or whitespace-only patient `Id` and child `PATIENT` keys, invalid nonempty dates, and child keys absent from the accepted patients table are rejected row by row. Nonblank keys are compared byte-for-byte as parsed; they are never trimmed into matches. Rejected rows do not enter the ingestion database. Exact duplicates are removed by comparing every parsed original column before date or unit normalization. One copy remains; rows that only become equal after normalization remain separate. Other blank fields are counted and retained; literal `NULL` and `N/A` text is not treated as a null token. Optional source row references are omitted because this reader does not currently expose a verified stable physical row number.

Each ingestion run that reaches database initialization writes a uniquely named, exclusive-create JSON sidecar next to the requested output database: `<database-name>.audit.<run-id>.json`. It contains aggregate counts only. For each table, `ROWS_SOURCE = EXACT_FULL_ROW_DUPLICATE_REMOVED + sum(REJECTED_*) + ROWS_ACCEPTED`; the runner validates this reconciliation before proceeding. Missing optional-field counts and normalization counts are descriptive and are not added to the reconciliation equation. File parsing or schema failures stop the run; an exact rejected-row count is not claimed when the file cannot be reliably processed. Audit-write failure is reported and never overwrites an existing sidecar. The one-command runner requires exactly one valid successful sidecar before it proceeds. A missing, invalid, or failed report makes the pipeline fail and triggers cleanup of that run's recognized artifacts. A standalone ingestion can have already published its database when sidecar writing fails; it still exits with failure and does not print success.

The previously reported read-only date-format preflight found no malformed or unrecognized values in the seven configured date columns. Its aggregate format counts were: `patients.BIRTHDATE` 3,539 date-only; `patients.DEATHDATE` 2,000 blank and 1,539 date-only; `conditions.START` 35,874 date-only; `conditions.STOP` 22,007 blank and 13,867 date-only; `medications.START` 371,210 timestamps; `medications.STOP` 11,819 blank and 359,391 timestamps; `observations.DATE` 1,480,409 timestamps. These are preflight results, not counts from an ingestion run using the current audit implementation. Current duplicate, blank, unit, and unmapped-name counts must be read from a local sidecar generated for that run.

`medications` has derived `GENERIC_NAME` and `GENERIC_NAME_STATUS` columns. A conservative, case-insensitive whole-phrase allowlist recognizes explicit generic ingredient names found in the supplied synthetic descriptions, including metformin. It lowercases recognized phrases, preserves explicit salt/form qualifiers, and ignores bracketed brand labels. A combination maps only when its components are separated by a spaced `+` or `/` and every component matches exactly one allowlisted phrase; an unrecognized component leaves the whole description unmapped. Formulation slashes such as `MG/ML` are not separators. Brand-only, product-code-only, and ambiguous descriptions remain unmapped. This is not an RxNorm code crosswalk, and the allowlist is incomplete; no ingredients are inferred from codes or brands. The audit sidecar reports aggregate mapped and unmapped medication-row counts.

The medication count endpoint accepts only exact allowlisted generic ingredient phrases. It matches whole normalized ingredients, not arbitrary substrings. A recognized salt form can match its shorter generic name only when the unsalted name is also allowlisted (for example, `metformin` matches `metformin hydrochloride`). Combination-name queries require the complete normalized combination; ingredient queries can match that ingredient as a component. Counts remain distinct-patient aggregates and are suppressed below 10.

Observations retain their original `VALUE` and `UNITS` and now have derived `CANONICAL_VALUE`, `CANONICAL_UNIT`, and `UNIT_NORMALIZATION_STATUS` fields. Rules are code-specific: `10834-0` globulin converts `g/L` to `g/dL` by dividing the numeric value by 10; `g/dL` is accepted for `10834-0`, `1751-7`, `2885-2`, `718-7`, and `786-4`; `U/L` and `[iU]/L` normalize to `U/L` without changing values only for enzyme codes `1742-6`, `1920-8`, and `6768-6`; `33914-3` accepts `mL/min/{1.73_m2}`. Its `mL/min` values remain incompatible because absolute and body-surface-area-indexed rates cannot be converted without additional information. HbA1c `4548-4` remains canonical only at `%`. Other code/unit pairs remain unmapped; missing, incompatible, and failed conversions are separately counted. The research SQL remains unchanged and continues to use the original HbA1c `%` values.

Optional arguments are the input data directory and output database path:

```powershell
node src/ingest.mjs
node src/ingest.mjs data/coherent-clinical-data-csv data/dumroo-clinical.duckdb
node src/verify-db.mjs
```

The ingestion defaults are `data/coherent-clinical-data-csv/` and `data/dumroo-clinical.duckdb`. Verification opens the database read-only and reports table counts.

Pseudonymization reads the source database read-only and writes a separate database. The patient `Id` and the `PATIENT` keys in all three child tables continue to use the existing deterministic, keyed HMAC-SHA-256 algorithm and namespace, so patient joins are unchanged. Direct identifiers that the PDF says to replace use a second keyed HMAC with a domain specific to the identifier type or field. Ingestion reads these fields as text so numeric-looking identifiers keep leading zeros. The same `ENCOUNTER` domain is used in conditions, medications, and observations so shared encounter keys receive the same surrogate. Null and blank values remain missing. Surrogates are opaque tokens, not realistic personal details. The HMAC key is not logged and no source-to-surrogate map is saved.

The sanitized projection retains pseudonymous surrogate columns for patient `SSN`, `DRIVERS`, `PASSPORT`, name fields (`PREFIX`, `FIRST`, `LAST`, `SUFFIX`, `MAIDEN`), birthplace and address/location fields (`BIRTHPLACE`, `ADDRESS`, `CITY`, `STATE`, `COUNTY`, `ZIP`, `LAT`, `LON`); child-table `ENCOUNTER` fields; and medication `PAYER`. These fields are retained only as domain-separated HMAC tokens. Unneeded patient demographics and financial fields (`DEATHDATE`, `MARITAL`, `RACE`, `ETHNICITY`, `GENDER`, `HEALTHCARE_EXPENSES`, `HEALTHCARE_COVERAGE`) remain omitted. `BIRTHDATE` is a sensitive clinical field, not classified as an identifier; it is retained for the validated age-at-first-metformin calculation and must stay local with restricted access. No raw source patient key or direct-identifier value is retained in the sanitized projection.

Existing database files are not updated in place. A sanitized database created before this direct-identifier change still has the earlier omission-only projection; run the pipeline on an authorized same-layout input folder to generate a fresh sanitized output with surrogate columns. This pass did not rebuild or alter any existing database.

The sanitized projection also retains the clinical fields used by the research query. Original medication descriptions and observation values/units are preserved. Pseudonymization reports aggregate row and key-integrity checks and rejects orphan references from any child table before publication; it does not silently remove those records or alter the source database. The output must not already exist.

`DUMROO_PSEUDONYM_KEY` must be exactly 64 hexadecimal characters (32 bytes). Supply it from a local secret store or protected process environment; never put the key in source control, this README, `AI_LOG.md`, or test fixtures. Keep the same secret to reproduce the same pseudonyms. A different key creates different pseudonyms.

```powershell
node src/pseudonymize.mjs
```

Defaults are `data/dumroo-clinical.duckdb` as input and `data/dumroo-sanitized.duckdb` as output. Optional positional arguments override those paths:

```powershell
node src/pseudonymize.mjs <input-database-path> <new-output-database-path>
```

Run the complete pipeline with one command. The input folder must contain the four CSVs listed above. Each run creates a unique output folder under `data/pipeline-runs/`. After all stages pass, the runner removes that run's raw ingestion database and its database sidecars, retains the sanitized database and aggregate ingestion audit sidecar, and reports the sanitized database and audit report paths. On stage failure it removes known artifacts from that run only. If cleanup cannot be confirmed, it reports failure and leaves the run directory for manual review. Existing databases and CSVs are not overwritten or deleted; a raw database from an earlier manual ingestion is outside this runner's ownership and is not removed.

```powershell
node src/pipeline.mjs data/coherent-clinical-data-csv
```

You can pass any same-layout input folder and an optional output root:

```powershell
node src/pipeline.mjs <input-data-directory> [output-root]
```

Set `DUMROO_PSEUDONYM_KEY` in the local process environment before running. The runner invokes ingestion, pseudonymization, the shared research SQL, and independent validation in order. It stops at the first failed stage and withholds stage diagnostics. On success it prints stage status, two aggregate research counts, and generated output paths. For a known project dataset, the standalone validator with no path also checks the recorded project counts; with an explicit database path it performs data-independent count reconciliation.

## Research query and validation

Run the shared query or the independent validator against the default sanitized database:

```powershell
node src/run-research-query.mjs
node src/validate-research-query.mjs
```

The validated project dataset result is 215 eligible adults, 66 qualifying patients, 66 distinct qualifying patients, and 149 nonqualifying patients. These are aggregate results for this dataset, not values hard-coded into the API query.

## HTTP API

Start the server on port 3000, or set `PORT` to another port:

```powershell
npm start
```

The app can be imported in tests without starting a listener.

| Endpoint | Behavior |
| --- | --- |
| `GET /health` | Returns `{ "status": "ok" }`. |
| `GET /api/research/summary` | Requires a bearer token, runs the fixed research query against `data/dumroo-sanitized.duckdb` in DuckDB read-only mode, and returns aggregate counts only. |
| `GET /api/research/counts/diagnosis?code=...` | Returns the suppressed count of distinct patients for a diagnosis code. |
| `GET /api/research/counts/lab?code=...&operator=...&value=...&unit=...` | Returns the suppressed count of distinct patients meeting a validated lab comparison with an explicit unit. Operators are `gt`, `gte`, `lt`, `lte`, and `eq`. |
| `GET /api/research/counts/medication?name=...` | Returns the suppressed count of distinct patients for an allowlisted normalized ingredient, including supported salt-form aliases. |

Set `DUMROO_SANITIZED_DB` to use another sanitized database file. The medication count route requires the current medication-normalized schema with `GENERIC_NAME` and `GENERIC_NAME_STATUS`; older sanitized databases are not migrated automatically and must be replaced by a fresh pipeline output path. Every aggregate route applies the minimum count of 10 to each count it returns. A count below 10 is represented as `{ "suppressed": true, "reason": "below_minimum_count" }`; the exact count is omitted. Database and query failures return a generic error without DuckDB error text or database paths.

Set `DUMROO_API_TOKEN` to a high-entropy secret in the server process environment. Send it as `Authorization: Bearer <token>`. Missing or invalid credentials receive the same generic 401 response. If the server token is not configured, the endpoint fails closed with a generic 503. Never put the token in source control or logs. `/health` remains public.

Authenticated summary requests are limited to 30 per remote client address per 60-second in-memory window. Access auditing writes only a timestamp and fixed outcome category (`success`, `unauthorized`, `rate_limited`, `database_error`, or `unconfigured`); it does not record client addresses, tokens, or query details. The limiter uses the socket peer address and ignores forwarded-address headers. It resets when the process restarts, is local to one process, and may treat all users behind a proxy as one client. It is not a substitute for deployment-level authentication, proxy configuration, durable rate limiting, access review, or defenses against every repeated/overlapping-query inference attack.

The API returns no patient-level records. The summary route uses the fixed research query; the three count routes accept validated aggregate inputs and use parameterized values, with only a small allowlist of comparison operators. The local CLI scripts currently print their aggregate results without the API's suppression wrapper; use them only for the known local project dataset. Applying the same suppression to generalized CLI use remains future hardening.

Suppressing each count below 10 does not by itself prevent inference from repeated overlapping queries: two larger allowed totals can sometimes be subtracted to reveal a small group's result. The API has validated aggregate inputs but no query-history overlap detector or other comprehensive inference control. Bearer authentication, the in-memory request limit, and fixed-outcome auditing are implemented. Stronger deployment access governance and defenses against every overlapping-query inference remain outstanding. See [DESIGN.md](DESIGN.md) for the risk and limits.

## Tests

Run all tests:

```powershell
npm test
```

Run only the endpoint tests:

```powershell
node --test tests/research-summary.test.js
```

Endpoint tests create temporary databases containing synthetic values. They cover successful aggregate results, suppression below 10, database errors, cleanup failure, and importing the app without opening a listening port. The existing pseudonym function and DuckDB checkpoint tests also use synthetic or temporary data.

The latest full test suite passed 55 tests (0 failures). Synthetic pipeline tests exercise the real ingestion, pseudonymization, shared-query, and validation stages with temporary CSVs; they cover deterministic direct-identifier surrogates, domain separation, shared encounter consistency, stable patient pseudonyms, safe logs/audit output, successful raw database cleanup, failure cleanup, cleanup-failure reporting, and preservation of unrelated files. API tests cover credentials, deterministic request limits, safe access audit records, synthetic marker absence from successful and error responses, suppression, health, database errors, short generic-name aliases, exact combination matching, ambiguous names, and distinct-patient counts. Synthetic adversarial tests cover all seven configured date columns, empty dates, invalid/missing/orphan row rejection, duplicate removal, source-vs-normalized duplicate distinction, required-column failure, audit reconciliation, and wrong-unit HbA1c. Medication and unit tests cover the explicit allowlist, metformin, combinations, ambiguous/brand-only text, formulation slashes, code-specific unit rules, conversion, and incompatible units. These tests check aggregate-only audit output, source preservation, and cleanup. They are regression tests; they do not complete the separate hackathon demo deliverable. The full real-data pipeline was not run in this pass, so no new real-data affected-row audit or cleaned-dataset research counts were generated.

## Short demo sequence

This sequence uses the already-generated sanitized database and synthetic regression fixtures. It does not need a new ingestion run:

1. Run `node src/validate-research-query.mjs` to show the independent aggregate validation already available for the local sanitized database.
2. Set `DUMROO_API_TOKEN` in the server process environment, run `npm start`, and in a second PowerShell terminal call `Invoke-RestMethod -Headers @{ Authorization = "Bearer $env:DUMROO_API_TOKEN" } http://127.0.0.1:3000/api/research/summary | ConvertTo-Json -Depth 4`. Do not display the environment value in the demo.
3. Run `node --test tests/adversarial-data-quality.test.js` to show the synthetic malformed-date, wrong-unit, and orphan-key responses.

For a fresh same-layout folder, the one-command pipeline invocation is `node src/pipeline.mjs <input-data-directory>`. It requires a locally configured pseudonymization key; never include the key in a recording or submission. Do not narrate patient rows or show database contents.

Selected temporary test fixtures substitute an exclusive file copy for the final publication operation because native hard-link creation is denied in the Windows test environment. Native Windows hard-link publication behavior remains unverified.

## Implemented and remaining

Implemented: schema inspection, strict CSV ingestion with written-date-prefix parsing, row-level exclusion of invalid dates/missing required keys/unknown patient references, exact source-row duplicate removal before normalization, reconciled aggregate JSON audit sidecars, code-specific lab normalization for the documented cases above, stable patient-key HMAC and domain-separated direct-identifier HMAC surrogates in a separate sanitized database, a one-command end-to-end pipeline for same-layout input folders, the research query and independent validation, the existing HTTP endpoints, API count suppression, and synthetic regression tests described above.

Still incomplete for the full hackathon specification: generic medication-name normalization remains partial because it uses a conservative text allowlist rather than a pinned RxNorm code crosswalk; many lab code/unit pairs remain unmapped pending authoritative code-specific definitions; and a new real-data affected-row audit has not been generated with the latest rules. Strict CSV parsing/schema failures stop the run and cannot claim a row count when exact accounting is unavailable. The one-page design and demo sequence are documented, but a recorded/live demo remains to be delivered. The API controls are process-local and do not provide distributed limits, per-user access review, or protection from every inference attack. Aggregate routes do not detect overlapping-query disclosure. Native Windows hard-link publication also needs verification.
