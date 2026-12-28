import test from 'node:test';
import assert from 'node:assert/strict';
import { DuckDBInstance, DuckDBScalarFunction, VARCHAR } from '@duckdb/node-api';
import {
  VERIFIED_MEDICATION_MAPPINGS,
  extractGenericIngredients,
  genericIngredientQueryMatch,
  medicationNormalizationProjection,
  observationUnitNormalizationProjection,
} from '../src/normalization-rules.mjs';

async function withConnection(callback) {
  let instance;
  let connection;
  try {
    instance = await DuckDBInstance.create(':memory:');
    connection = await instance.connect();
    await callback(connection);
  } finally {
    let cleanupError;
    for (const close of [() => connection?.closeSync(), () => instance?.closeSync()]) {
      try {
        close();
      } catch (error) {
        cleanupError ??= error;
      }
    }
    if (cleanupError) throw cleanupError;
  }
}

test('whole explicit generic ingredient names, including metformin, normalize consistently', () => {
  assert.equal(extractGenericIngredients('Amlodipine 5 MG Oral Tablet'), 'amlodipine');
  assert.equal(extractGenericIngredients('Metformin Hydrochloride 500 MG Oral Tablet'), 'metformin hydrochloride');
  assert.equal(extractGenericIngredients('Metformin 500 MG Oral Tablet'), 'metformin');
  assert.equal(extractGenericIngredients('Amlodipine 5 MG Oral Tablet'), extractGenericIngredients('Amlodipine 5 MG Oral Tablet'));
  assert.ok(VERIFIED_MEDICATION_MAPPINGS.includes('metformin hydrochloride'));
});

test('combination names map only when all explicitly named ingredients are allowlisted', () => {
  assert.equal(
    extractGenericIngredients('Amlodipine 5 MG + Lisinopril 10 MG Oral Tablet'),
    'amlodipine + lisinopril',
  );
  assert.equal(
    extractGenericIngredients('Amlodipine 5 MG + Unlistedcillin 125 MG Oral Tablet'),
    null,
  );
  assert.equal(
    extractGenericIngredients('Amlodipine 5 MG / Unlistedcillin 2 MG Oral Tablet'),
    null,
  );
});

test('brand labels, product codes, ambiguous text, and formulation slashes are handled conservatively', () => {
  assert.equal(extractGenericIngredients('[BrandOnly] 10 MG Oral Tablet'), null);
  assert.equal(extractGenericIngredients('[BrandOnly] Metformin Hydrochloride 500 MG Tablet'), 'metformin hydrochloride');
  assert.equal(extractGenericIngredients('NDA020503 200 ACTUAT'), null);
  assert.equal(extractGenericIngredients('ASA 81 MG Oral Tablet'), null);
  assert.equal(extractGenericIngredients('Amlodipine 5 MG/ML Oral Solution'), 'amlodipine');
  assert.equal(extractGenericIngredients('BrandOnly 10 MG Oral Tablet'), null);
  assert.equal(extractGenericIngredients('Unlistedcillin 10 MG Oral Tablet'), null);
  assert.equal(extractGenericIngredients('  LISINOPRIL   10 mg oral tablet '), 'lisinopril');
});

test('medication query aliases use exact allowlisted ingredients and preserve combination boundaries', () => {
  assert.deepEqual(genericIngredientQueryMatch('metformin'), {
    kind: 'ingredient',
    names: ['metformin hydrochloride', 'metformin'],
  });
  assert.deepEqual(genericIngredientQueryMatch('METFORMIN HYDROCHLORIDE'), {
    kind: 'ingredient',
    names: ['metformin hydrochloride', 'metformin'],
  });
  assert.deepEqual(genericIngredientQueryMatch('metformin hydrochloride + lisinopril'), {
    kind: 'combination',
    names: ['metformin hydrochloride + lisinopril'],
  });
  assert.equal(genericIngredientQueryMatch('metformin XR'), null);
  assert.equal(genericIngredientQueryMatch('metformin + unknown ingredient'), null);
  assert.equal(genericIngredientQueryMatch('formin'), null);
});

test('ingestion projection calls the deterministic extractor and reports mapped/unmapped status', async () => {
  await withConnection(async (connection) => {
    const fn = DuckDBScalarFunction.create({
      name: 'extract_generic_ingredients',
      parameterTypes: [VARCHAR],
      returnType: VARCHAR,
      specialHandling: true,
      mainFunction: (_info, chunk, output) => {
        for (let i = 0; i < chunk.rowCount; i += 1) output.setItem(i, extractGenericIngredients(chunk.getColumnVector(0).getItem(i)));
        output.flush();
      },
    });
    try {
      connection.registerScalarFunction(fn);
      const [genericExpression, statusExpression] = medicationNormalizationProjection('description');
      const reader = await connection.runAndReadAll(`
        SELECT ${genericExpression}, ${statusExpression}
        FROM (VALUES
          ('Amlodipine 5 MG Oral Tablet'),
          ('Amlodipine 5 MG + Lisinopril 10 MG Oral Tablet'),
          ('Amlodipine 5 MG + Unknowncillin 10 MG Tablet'),
          ('[BrandOnly] 5 MG Tablet')
        ) AS v(description)
      `);
      try {
        assert.deepEqual(reader.getRows(), [
          ['amlodipine', 'mapped'],
          ['amlodipine + lisinopril', 'mapped'],
          [null, 'unmapped'],
          [null, 'unmapped'],
        ]);
      } finally {
        reader.closeSync();
      }
    } finally {
      fn.destroySync();
    }
  });
});

test('unit normalization is code-specific, preserves source fields, and converts compatible mass units', async () => {
  await withConnection(async (connection) => {
    const [canonicalExpression, valueExpression, statusExpression] = observationUnitNormalizationProjection('code', 'units', 'value');
    const reader = await connection.runAndReadAll(`
      SELECT code, units, value, ${canonicalExpression}, ${valueExpression}, ${statusExpression}
      FROM (VALUES
        ('4548-4', '%', '6.0'),
        ('4548-4', 'mmol/mol', '6.0'),
        ('9999-9', 'mg/dL', '1.2'),
        ('10834-0', 'g/L', '50'),
        ('10834-0', 'g/L', 'not-numeric'),
        ('10834-0', 'g/dL', '5'),
        ('1751-7', 'g/dL', '4.0'),
        ('1742-6', '[iU]/L', '25.4'),
        ('9999-9', '[iU]/L', '25.4'),
        ('33914-3', 'mL/min/{1.73_m2}', '70'),
        ('33914-3', 'mL/min', '70')
      ) AS v(code, units, value)
    `);
    try {
      const rows = reader.getRows();
      assert.deepEqual(rows.map((row) => [row[0], row[1], row[2], row[3], row[5]]), [
        ['4548-4', '%', '6.0', '%', 'canonical'],
        ['4548-4', 'mmol/mol', '6.0', null, 'incompatible'],
        ['9999-9', 'mg/dL', '1.2', null, 'unmapped'],
        ['10834-0', 'g/L', '50', 'g/dL', 'converted'],
        ['10834-0', 'g/L', 'not-numeric', 'g/dL', 'conversion_failed'],
        ['10834-0', 'g/dL', '5', 'g/dL', 'canonical'],
        ['1751-7', 'g/dL', '4.0', 'g/dL', 'canonical'],
        ['1742-6', '[iU]/L', '25.4', 'U/L', 'canonical'],
        ['9999-9', '[iU]/L', '25.4', null, 'unmapped'],
        ['33914-3', 'mL/min/{1.73_m2}', '70', 'mL/min/{1.73_m2}', 'canonical'],
        ['33914-3', 'mL/min', '70', null, 'incompatible'],
      ]);
      assert.equal(Number(rows[3][4]), 5, 'g/L converts to g/dL by dividing by ten');
      assert.equal(rows[4][4], null, 'a nonnumeric convertible value does not receive a fabricated result');
      assert.equal(Number(rows[5][4]), 5, 'canonical source values remain numerically unchanged');
      assert.equal(Number(rows[7][4]), 25.4, 'enzyme unit label normalization does not change values');
      assert.equal(rows[10][4], null, 'absolute eGFR is not converted to a BSA-indexed value');
    } finally {
      reader.closeSync();
    }
  });
});
