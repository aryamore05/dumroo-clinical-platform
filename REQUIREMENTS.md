# Dumroo Problem 3 requirements checklist

Source: the provided *Dumroo Hackathon 2026 - Clinical Data Platform* specification PDF (2 pages). This checklist separates required work from explicitly optional bonus work. It records the specification, not implementation status.

## Mandatory requirements

### Research question and interpretation

- [ ] Answer: **How many patients aged 18 or over when they started metformin, with type 2 diabetes, had at least one HbA1c above 5.7% after their first metformin date?**
- [ ] Treat type 2 diabetes as diagnosis name `Diabetes` with SNOMED code `44054006`; count a diagnosis from any date.
- [ ] Define the first metformin date as the earliest `START` date among all metformin medication rows for a patient.
- [ ] Count an HbA1c observation only when it was taken on a later calendar day than that patient's first metformin date. HbA1c is LOINC `4548-4`, measured in `%`.
- [ ] Use calendar dates as written in the files.
- [ ] Determine age at the first metformin date and include patients aged 18 or over then.

### Inputs and ingestion

- [ ] Accept a data-folder path as an option; do not hard-code patient IDs or the answer.
- [ ] Work on another folder with the same layout and different patients.
- [ ] Ingest all four CSV files into one store: `patients.csv`, `conditions.csv`, `medications.csv`, and `observations.csv`.
- [ ] Use `PATIENT` in the three non-patient files to match `patients.csv` `Id`.
- [ ] Record every rejected or removed row and its reason; do not silently drop rows.

The PDF describes the shared synthetic dataset as approximately 340 MB unzipped and lists these row counts: patients 3,539; conditions 35,874; medications 371,210; observations 1,480,409. These are source-dataset descriptions, not a substitute for inspecting the provided files.

### Normalization and data quality

- [ ] Normalize to one date format.
- [ ] Normalize medication names to generic drug names.
- [ ] Use one unit per lab test.
- [ ] Define and apply handling for repeated rows and blank values.
- [ ] Check that every record belongs to a known patient.
- [ ] Explain the handling rules and report how many rows each rule affected.

### Privacy and safe output

- [ ] Replace names, addresses, and all ID numbers, including patient IDs, with stable made-up IDs.
- [ ] Ensure no identifying detail appears in any output.
- [ ] Keep query results aggregated: count patients by diagnosis, lab value, or drug without showing individual records.
- [ ] Refuse counts under 10.
- [ ] Explain in writing how several queries could together reveal one person and how that risk would be handled.
- [ ] Use only the specified data and test data created for the project; never use real patient data.
- [ ] Never include passwords or API keys in the submission.
- [ ] Keep patient data local and out of Git. (Project handling constraint; the PDF also says not to upload the data.)

### Adversarial tests and demo

- [ ] Create at least three bad inputs of your own and show how the pipeline responds to each.
- [ ] Possible examples named in the PDF: a lab result in the wrong unit; an impossible date; a record for an unknown patient; or a query built to single out one patient.
- [ ] Include a short demo that answers the research question and shows the bad-input tests.

### Submission deliverables

- [ ] Working code with setup instructions.
- [ ] One command runs the pipeline on any folder with the same layout.
- [ ] Do not upload the data.
- [ ] A short demo answering the research question and showing bad-input tests.
- [ ] A one-page design document covering the design, its limits, what was left out, and why.
- [ ] An AI log recording what AI was used for, what it got wrong, and what was changed or rejected.

### Judging criteria (100 points)

- [ ] Data correctness, from ingestion to query results: 25 points.
- [ ] Privacy and safety, including bad-input tests: 25 points.
- [ ] Code quality: 20 points.
- [ ] Original thinking in the design, with or without bonuses: 15 points.
- [ ] Demo and explanation, including the AI log: 15 points.

### Final-round requirement

- [ ] Finalists must be ready to explain their code, answer a new research question, and make a small change during a 15-minute live call.

## Optional bonus criteria

- [ ] **Date shifting:** shift all dates for a patient by the same amount across all four files; the research-question answer must not change.
- [ ] **One feature of your own:** include a feature the prompt did not request and explain where the idea came from.

The PDF says bonuses add no points but may help break ties.

## Architecture and data-inspection implications

- [ ] Inspect headers, column types/formats, date vs timestamp fields, missingness, duplicate patterns, units, code/value representation, and patient-key integrity across the four CSVs before implementing transformations. Report only aggregate counts and schema metadata; never print row samples containing identifiers or other patient details.
- [ ] Check actual file sizes and row counts locally before choosing CSV ingestion settings and memory strategy. The listed dataset is large enough to make streaming or DuckDB-native CSV ingestion worth evaluating.
- [ ] Confirm how names, addresses, all ID columns, and patient keys are represented so privacy replacement is complete and joins remain stable.
- [ ] Resolve specification edge cases from actual schemas: medication name/code fields used to recognize metformin, medication `START` representation, birth-date representation, observation date/timestamp and value/unit fields, and whether repeated rows are exact duplicates or clinically distinct records.
- [ ] Design validation and rejection accounting so every removal has a reason and aggregate counts can be reported without exposing row content.
- [ ] Keep all source data, intermediate data, and database files local and excluded from version control. Keep logs, errors, demo output, and tests free of identifying values.

## Current implementation status

**Implemented and verified:** the research query and independent validation, reusable pipeline, aggregate API with suppression below 10, patient-key pseudonymization and domain-separated direct-identifier surrogates for the documented schema, aggregate audit reporting, synthetic adversarial tests, and raw database cleanup after successful pipeline completion.

**Partially implemented:** date and data-quality handling; generic medication-name and lab-unit normalization; deployment-grade API access controls and query-risk protections.

**Outstanding:** comprehensive normalization, deployment-grade authentication/access governance and overlapping-query protections, a recorded or live demo, and native Windows hard-link publication verification.

This section describes the project code separately from the specification checklist above. “Implemented” means code or tests currently exist; it does not imply that every related hackathon requirement is complete.

### Implemented

- Node.js ES modules with Express and `@duckdb/node-api`; the project test command is `npm test`.
- `src/inspect.mjs` reports schema and aggregate inspection metadata without printing source rows.
- `src/ingest.mjs` strictly parses the four CSV files into a persistent DuckDB database and refuses to overwrite an existing output. Missing required files/columns and CSV failures stop processing. `src/verify-db.mjs` opens the database read-only and checks table counts.
- `src/pipeline.mjs` runs ingestion, pseudonymization, the shared research query, and independent validation in order for a supplied same-layout data folder. Each run uses a unique output directory and stops on the first failed stage.
- After successful validation, the runner removes its own raw ingestion database and retains the sanitized database plus the aggregate-only ingestion audit report. Failed runs clean only known run-owned artifacts. Cleanup failure is reported; unexpected files are left untouched.
- Ingestion keeps configured date text during inference, validates the written ISO calendar-date prefix, and stores configured dates as `DATE`. Before normalization it removes exact duplicates by comparing all parsed original columns; rows merely equal after normalization remain separate. It rejects invalid-date rows, missing required patient keys, and child references absent from the accepted patients table, while continuing with valid rows. No physical source-row reference is emitted because a reliable stable row number is unavailable. A unique aggregate JSON sidecar records source, duplicate-removed, rejected-by-reason, and accepted counts; these reconcile per table. Missing optional-field and normalization counts are descriptive and may overlap. Missing required files/columns and strict CSV parsing failures stop processing and do not claim exact row counts when unavailable.
- `src/pseudonymize.mjs` reads the cleaned raw database read-only and creates a separate sanitized database. It uses a stable HMAC-SHA-256 key from `DUMROO_PSEUDONYM_KEY`, keeps the approved clinical projection plus derived normalization fields when present, preserves accepted rows, and reports aggregate row/key integrity checks.
- Patient `Id` and child `PATIENT` fields use the unchanged deterministic keyed patient HMAC. Patient `SSN`, `DRIVERS`, `PASSPORT`, `PREFIX`, `FIRST`, `LAST`, `SUFFIX`, `MAIDEN`, `BIRTHPLACE`, `ADDRESS`, `CITY`, `STATE`, `COUNTY`, `ZIP`, `LAT`, and `LON`, child-table `ENCOUNTER`, and medication `PAYER` are retained only as domain-separated keyed HMAC surrogate tokens; the same encounter domain preserves cross-table consistency. Ingestion reads those fields as text so numeric-looking identifiers keep leading zeros. Null and blank values remain missing. Unneeded patient fields (`DEATHDATE`, demographics, and healthcare expense/coverage fields) remain omitted. `BIRTHDATE` is a sensitive clinical field retained for the query, not classified as an identifier. No source-to-surrogate map is written. Synthetic tests verify deterministic output, domain separation, consistent encounter surrogates, and source-marker absence. The listed schema fields are covered; additional identifier columns in a changed input layout would require review.
- Medication normalization recognizes explicit whole generic-ingredient phrases through a conservative allowlist, including metformin; bracketed brand labels are ignored, and combinations map only when each component is explicitly recognized. Ambiguous, brand-only, code-only, and partially recognized combinations remain unmapped. This is not a pinned RxNorm code crosswalk and remains incomplete. Aggregate mapped/unmapped row counts are written to the ingestion sidecar. Observation normalization is code-specific: `10834-0` converts `g/L` to `g/dL`; five explicit codes accept `g/dL`; enzyme codes `1742-6`, `1920-8`, and `6768-6` map `[iU]/L` to `U/L` without changing values; `33914-3` accepts the indexed eGFR label and leaves absolute `mL/min` incompatible. Source values/units are retained, with derived canonical fields and aggregate statuses. Other code/unit pairs remain unmapped pending verified rules.
- `src/research-query.mjs` contains the query shared by the CLI and API. `src/validate-research-query.mjs` independently checks the result. The validated project dataset result is 215 eligible, 66 qualifying, 66 distinct qualifying, and 149 nonqualifying patients.
- `src/index.js` provides public `GET /health`, the fixed-query `GET /api/research/summary`, and authenticated aggregate count routes for diagnosis, lab comparisons with explicit units, and normalized medication ingredients. Count routes validate inputs, use parameterized values, and count distinct patients. Research routes require `DUMROO_API_TOKEN`, apply an in-memory per-socket-client limit, and record timestamp plus fixed outcome categories without client addresses, tokens, or query details. They use read-only DuckDB access, suppress every count below 10, and return generic errors. These controls do not provide durable distributed rate limiting or comprehensive overlapping-query protection.
- The medication count route accepts exact allowlisted ingredient phrases, matches whole normalized components, and supports a salt-form alias only when its base ingredient is also allowlisted. A query for a complete combination requires an exact normalized combination; arbitrary substring and free-form description matches are not used.
- Synthetic/temporary-data tests cover pseudonym callback behavior, DuckDB checkpoint behavior, endpoint success, count suppression, database failure, cleanup failure, and import behavior.
- `npm test` passed 55 tests (0 failures) after medication-query alias matching was added. Synthetic pipeline tests cover real stages with temporary CSVs, privacy surrogates, cleanup, and aggregate-only results. API tests cover authentication, limits, auditing, suppression, errors, short generic-name aliases, whole-component matching, combinations, ambiguity rejection, and distinct-patient counts. Synthetic adversarial tests cover malformed input in all seven configured date columns, blank dates, invalid/missing/orphan row exclusion, full-row duplicate removal, rows that only normalize to equal values, required-column failure, audit reconciliation, and wrong-unit HbA1c. Normalization tests cover explicit medication allowlist cases and code-specific lab-unit conversions/incompatibilities. Native Windows hard-link publication remains unverified because selected synthetic tests substitute exclusive-copy publication. The full real-data pipeline and cleaned-dataset research result were not run/verified in this pass. Synthetic coverage does not complete the separate demo deliverable.
- Ingestion excludes orphan child-table references and records aggregate rejection counts; pseudonymization independently rejects any orphan that remains before publishing the sanitized database.
- Observation normalization is code-specific: `10834-0` converts `g/L` to `g/dL`; five explicit codes accept `g/dL`; enzyme codes `1742-6`, `1920-8`, and `6768-6` map `[iU]/L` to `U/L` without changing values; `33914-3` accepts the indexed eGFR label and leaves absolute `mL/min` incompatible. Source values/units are retained, with derived canonical fields and aggregate statuses.
- `.gitignore` excludes `data/`, `*.duckdb`, `node_modules/`, `.env`, and `*.zip`.

### Incomplete or future work

- The one-command runner performs ingestion, pseudonymization, the research query, and validation. Schema inspection remains a separate optional command.
- Generic medication-name normalization is partial: a conservative lexical allowlist recognizes explicit names but does not resolve RxNorm codes or names outside the allowlist. Lab normalization covers only the explicit code-specific rules above; many of the 155 observed codes remain unmapped pending authoritative definitions. Incompatible units are preserved and counted.
- Exact duplicate rows are removed by full source-column comparison before normalization; clinically similar or post-normalization-equal rows are retained. Null, empty, and whitespace-only fields are counted as missing; literal `NULL`/`N/A` text is retained as text. No clinical values are invented.
- The aggregate audit sidecar reports counts by table and reason. Strict CSV parser failures are file-level failures and do not claim an exact rejected-row count. The previously reported date preflight counts are in `README.md`; no real-data duplicate, blank, unit, or unmapped-name report has been generated with the current implementation.
- The one-command runner requires exactly one privacy- and status-validated successful ingestion audit sidecar before continuing. If ingestion exits unsuccessfully or the report is absent/invalid, the runner fails and cleans known artifacts from that invocation. Standalone ingestion reports audit-write failure and exits unsuccessfully; because database publication occurs before sidecar creation, its just-published database may remain for manual handling. It is not a successful run, and an existing sidecar is never overwritten.
- The synthetic regression suite covers at least three adversarial input classes. `DESIGN.md` documents architecture, rules, limitations, and repeated-query disclosure risk; README contains a reproducible demo sequence. The project owner reports that a recorded demo accompanies the submission; it is not stored in this repository.
- The API has one fixed research-summary query and three validated aggregate count routes. Bearer authentication, a 30-request/60-second in-memory per-socket-client limit, and privacy-safe outcome auditing are implemented. The count routes do not have a query-history overlap detector. Durable/distributed limits, per-user identity and access review, deployment proxy policy, and restrictions against every overlapping-query inference remain incomplete or recommended.
- The lab aggregate endpoint filters the original observation `VALUE` and `UNITS` columns. It does not use `CANONICAL_VALUE` or `CANONICAL_UNIT`; lab count responses do not reflect normalized unit conversions.
- The API suppresses counts below 10; local research/validation CLI scripts print aggregate values directly and are intended for the known local project dataset. Generalized CLI suppression remains future hardening.
- Existing sanitized databases created before direct-identifier surrogate support are not changed in place and retain their earlier omission-only schema. Fresh pipeline outputs include the current surrogate fields.
- Selected tests substitute an exclusive file copy for the final publication operation in temporary fixtures. Native Windows hard-link publication has not been verified.
- Optional date shifting has not been implemented.

The official checklist above remains the source of the hackathon requirements. Its boxes are not used as an implementation-status indicator; use this section and `README.md` for the current project status.
