// Only fields classified as direct identifiers use these surrogate domains.
// The encounter domain is shared across child tables so encounter joins survive.
export const PSEUDONYMIZED_DIRECT_IDENTIFIER_FIELDS = Object.freeze({
  patients: Object.freeze([
    Object.freeze({ column: 'SSN', domain: 'id:ssn' }),
    Object.freeze({ column: 'DRIVERS', domain: 'id:drivers-license' }),
    Object.freeze({ column: 'PASSPORT', domain: 'id:passport' }),
    Object.freeze({ column: 'PREFIX', domain: 'name:prefix' }),
    Object.freeze({ column: 'FIRST', domain: 'name:first' }),
    Object.freeze({ column: 'LAST', domain: 'name:last' }),
    Object.freeze({ column: 'SUFFIX', domain: 'name:suffix' }),
    Object.freeze({ column: 'MAIDEN', domain: 'name:maiden' }),
    Object.freeze({ column: 'BIRTHPLACE', domain: 'location:birthplace' }),
    Object.freeze({ column: 'ADDRESS', domain: 'address:street' }),
    Object.freeze({ column: 'CITY', domain: 'address:city' }),
    Object.freeze({ column: 'STATE', domain: 'address:state' }),
    Object.freeze({ column: 'COUNTY', domain: 'address:county' }),
    Object.freeze({ column: 'ZIP', domain: 'address:postal-code' }),
    Object.freeze({ column: 'LAT', domain: 'address:latitude' }),
    Object.freeze({ column: 'LON', domain: 'address:longitude' }),
  ]),
  conditions: Object.freeze([Object.freeze({ column: 'ENCOUNTER', domain: 'encounter' })]),
  medications: Object.freeze([
    Object.freeze({ column: 'ENCOUNTER', domain: 'encounter' }),
    Object.freeze({ column: 'PAYER', domain: 'payer' }),
  ]),
  observations: Object.freeze([Object.freeze({ column: 'ENCOUNTER', domain: 'encounter' })]),
});

// These non-identifier patient fields are unnecessary for this research query.
// BIRTHDATE is intentionally retained separately because the query needs age.
export const OMITTED_NONRESEARCH_PATIENT_FIELDS = Object.freeze([
  'DEATHDATE', 'MARITAL', 'RACE', 'ETHNICITY', 'GENDER',
  'HEALTHCARE_EXPENSES', 'HEALTHCARE_COVERAGE',
]);
