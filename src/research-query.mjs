// Shared by the CLI and API so the research criteria have one implementation.
export const RESEARCH_SUMMARY_SQL = `
WITH first_metformin AS (
  SELECT
    PATIENT,
    MIN(CAST(START AS DATE)) AS first_metformin_date
  FROM medications
  WHERE lower(DESCRIPTION) LIKE '%metformin%'
  GROUP BY PATIENT
),
eligible_patients AS (
  SELECT
    fm.PATIENT,
    fm.first_metformin_date
  FROM first_metformin fm
  JOIN patients p ON p.Id = fm.PATIENT
  WHERE
    date_diff('year', p.BIRTHDATE, fm.first_metformin_date)
      - CASE
          WHEN strftime(p.BIRTHDATE, '%m-%d')
             > strftime(fm.first_metformin_date, '%m-%d')
          THEN 1
          ELSE 0
        END >= 18
    AND EXISTS (
      SELECT 1
      FROM conditions c
      WHERE c.PATIENT = fm.PATIENT
        AND c.CODE = 44054006
    )
),
qualifying_patients AS (
  SELECT DISTINCT ep.PATIENT
  FROM eligible_patients ep
  JOIN observations o ON o.PATIENT = ep.PATIENT
  WHERE
    o.CODE = '4548-4'
    AND trim(o.UNITS) = '%'
    AND CAST(o.DATE AS DATE) > ep.first_metformin_date
    AND TRY_CAST(trim(o.VALUE) AS DOUBLE) > 5.7
)
SELECT
  (SELECT COUNT(*) FROM eligible_patients) AS eligible_adults_with_type2_diabetes,
  (SELECT COUNT(*) FROM qualifying_patients) AS qualifying_patients;
`;
