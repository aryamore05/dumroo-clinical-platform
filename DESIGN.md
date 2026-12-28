# Mini Clinical Data Platform

## Design
Node.js, DuckDB and Express. One command (`node src/pipeline.mjs <data-folder>`) loads four CSVs, cleans them, writes a pseudonymized database, runs the research query and validates it. The raw database made by the run is deleted after success.

**Result:** 215 eligible adults with type 2 diabetes; **66** had an HbA1c above 5.7% on a later day than their first metformin date. A separate validator returns the same counts.

## Data rules and results
- Dates are stored as written, with no timezone shift.
- Exact duplicates are removed (1,249 observation rows).
- Impossible dates, missing patient keys and unknown patients are excluded and counted by reason. The shared dataset had none.
- Blank optional fields are kept and counted.
- Medication rows mapped to generic names: 319,351 of 371,210 (86%).
- Lab rows: 144,325 canonical, 12,773 converted, 14,640 incompatible, 1,255,591 unmapped, 51,831 without a unit.

## Privacy
Patient IDs and other identifiers are replaced with keyed HMAC tokens or omitted if unused. Birth date stays in the local database to calculate age. The API needs a token, returns counts only and suppresses counts under 10.

Medication count queries accept exact allowlisted generic names and match whole normalized ingredient components. A salt-form alias is accepted only when its base ingredient is also allowlisted; complete combination-name queries require an exact normalized combination. Arbitrary substring and free-form description matching are rejected.

Lab aggregate queries use original `VALUE` and `UNITS`; they do not apply the ingestion's derived canonical value/unit fields. **Overlapping queries:** two allowed counts can be subtracted to reveal a small group. I would add per-user query budgets and history, refuse queries that differ by fewer than 10 patients, and round counts. This is not built.

## Bad inputs tested
Impossible date, unknown patient, HbA1c in the wrong unit, and a count below 10. The test suite has 55 passing tests.

## Extra features
Rate limiting and access logging for the API, to limit and trace repeated querying.

## Limits and what was left out
- Drug-name and lab-unit coverage is incomplete. No full RxNorm or unit catalogue was used.
- Lab counts filter on original units and values, not converted ones.
- The audit has counts, not source row numbers.
- No date shifting (bonus) or web interface, to focus on correctness. The project owner reports that a short demo video accompanies the submission; the video is not stored in this repository.

## AI log
Used Claude, ChatGPT and Codex for planning, code, tests and review.

| AI got wrong | What I changed or rejected |
|---|---|
| A suggested inspection script would print raw patient rows | Removed that output |
| UTC timestamps shifted dates in IST | Stored the written date |
| A DuckDB version that could not be installed | Used a published version |
| Claim that `getRowObjectsJson()` does not exist | Rejected it |
