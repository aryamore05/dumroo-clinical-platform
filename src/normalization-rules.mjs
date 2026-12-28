// Conservative lexical allowlist of generic ingredient phrases observed in the
// supplied synthetic descriptions. It is not a code or brand crosswalk. We
// preserve the explicit ingredient phrase (including salt/form qualifiers).
const ingredients = [...new Set([
  'insulin human isophane', 'metformin hydrochloride', 'metformin', 'warfarin sodium',
  'verapamil hydrochloride', 'fluticasone propionate', 'naproxen sodium',
  'losartan potassium', 'calcium carbonate', 'alendronic acid',
  'leuprolide acetate', 'penicillin v potassium', 'oxycodone hydrochloride',
  'meperidine hydrochloride', 'medroxyprogesterone acetate', 'ferrous sulfate',
  'donepezil hydrochloride', 'oxaliplatin', 'memantine hydrochloride',
  'phenazopyridine hydrochloride', 'insulin lispro', 'epirubicin hydrochloride',
  'diphenhydramine hydrochloride', 'atropine sulfate', 'amiodarone hydrochloride',
  'clonazepam', 'levothyroxine sodium', 'chlorpheniramine maleate',
  'ethinyl estradiol', 'doxorubicin hydrochloride', 'fexofenadine hydrochloride',
  'epoetin alfa', 'nitroglycerin', 'digoxin', 'clopidogrel', 'cisplatin',
  'paclitaxel', 'acetaminophen', 'furosemide', 'etoposide', 'carvedilol',
  'amoxicillin', 'ibuprofen', 'alteplase', 'galantamine', 'vitamin b 12',
  'captopril', 'aspirin', 'leucovorin', 'etonogestrel', 'atorvastatin',
  'nitrofurantoin', 'hydrocortisone', 'naproxen', 'epinephrine', 'diazepam',
  'sertraline', 'cyclophosphamide', 'tacrine', 'allopurinol', 'cefuroxime',
  'loratadine', 'lisinopril', 'amlodipine', 'hydrochlorothiazide', 'simvastatin',
  'albuterol', 'warfarin', 'sacubitril', 'docetaxel',
].map((name) => name.toLowerCase().replaceAll(/\s+/g, ' ')))];

export const EXPLICIT_INGREDIENT_ALLOWLIST = Object.freeze(ingredients);
// Keep the prior export name to avoid breaking existing imports. These are
// lexical allowlist entries, not externally verified RxNorm code mappings.
export const VERIFIED_MEDICATION_MAPPINGS = EXPLICIT_INGREDIENT_ALLOWLIST;
export const NORMALIZATION_RULE_VERSION = '4-ingestion-quality-and-unit-rules';

const escapedIngredients = ingredients
  .slice()
  .sort((a, b) => b.length - a.length)
  .map((name) => ({
    name,
    pattern: new RegExp(`(^|[^a-z0-9])${name.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^a-z0-9])`, 'gi'),
  }));

// A short ingredient query may stand for an explicitly allowlisted salt form
// only when the unsalted name is itself allowlisted. This creates no open
// ended substring matching and does not collapse unrelated ingredient names.
const genericSaltQualifiers = ['hydrochloride', 'potassium', 'sodium'];

function ingredientMatchKey(name) {
  for (const qualifier of genericSaltQualifiers) {
    const suffix = ` ${qualifier}`;
    if (!name.endsWith(suffix)) continue;
    const baseName = name.slice(0, -suffix.length);
    if (ingredients.includes(baseName)) return baseName;
  }
  return name;
}

export function genericIngredientQueryMatch(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const phrase = value.replace(/\[[^\]]*\]/g, ' ').replaceAll(/\s+/g, ' ').trim().toLowerCase();
  if (phrase === '') return null;

  // Queries must be ingredient names, not free-form medication descriptions.
  // A combination is accepted only when every whole component is allowlisted.
  const components = phrase.split(/\s+\+\s+|\s+\/\s+/);
  if (components.some((component) => !ingredients.includes(component))) return null;
  if (components.length > 1) {
    return { kind: 'combination', names: [components.join(' + ')] };
  }

  const key = ingredientMatchKey(components[0]);
  return {
    kind: 'ingredient',
    names: ingredients.filter((ingredient) => ingredientMatchKey(ingredient) === key),
  };
}

function explicitIngredients(component) {
  // Brackets are RxNorm brand labels in these descriptions, never ingredients.
  const searchable = component.replace(/\[[^\]]*\]/g, ' ').toLowerCase().replaceAll(/\s+/g, ' ');
  const found = [];
  const occupied = [];
  for (const { name, pattern } of escapedIngredients) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(searchable)) !== null) {
      const start = match.index + match[1].length;
      const end = start + name.length;
      if (occupied.some(([left, right]) => start < right && end > left)) continue;
      occupied.push([start, end]);
      found.push({ name, start });
    }
  }
  return found.sort((a, b) => a.start - b.start).map(({ name }) => name);
}

export function extractGenericIngredients(description) {
  if (typeof description !== 'string' || description.trim() === '') return null;
  const text = description.replace(/\[[^\]]*\]/g, ' ').replaceAll(/\s+/g, ' ').trim();
  const separator = /\s+\+\s+|\s+\/\s+/;
  const parts = text.split(separator);
  if (parts.length > 1) {
    const componentIngredients = parts.map(explicitIngredients);
    // Every explicit component must resolve to exactly one allowlisted name.
    // Otherwise the complete combination remains unmapped.
    if (componentIngredients.some((matches) => matches.length !== 1)) return null;
    return [...new Set(componentIngredients.flat())].join(' + ');
  }
  const matches = explicitIngredients(text);
  if (matches.length !== 1) return null;
  return matches[0];
}

export function medicationNormalizationProjection(
  descriptionColumn,
) {
  const genericCase = `extract_generic_ingredients(CAST(${descriptionColumn} AS VARCHAR))`;
  const mappedStatus = `CASE WHEN ${genericCase} IS NULL THEN 'unmapped' ELSE 'mapped' END`;
  return [
    `${genericCase} AS "GENERIC_NAME"`,
    `${mappedStatus} AS "GENERIC_NAME_STATUS"`,
  ];
}

export function observationUnitNormalizationProjection(codeColumn, unitsColumn, valueColumn) {
  const code = `CAST(${codeColumn} AS VARCHAR)`;
  const unit = `trim(CAST(${unitsColumn} AS VARCHAR))`;
  const value = `TRY_CAST(${valueColumn} AS DECIMAL(38, 12))`;
  const unitMissing = `${unitsColumn} IS NULL OR ${unit} = ''`;
  const isHba1cPercent = `${code} = '4548-4' AND ${unit} = '%'`;
  const isGlobulin = `${code} = '10834-0'`;
  const isEnzyme = `${code} IN ('1742-6', '1920-8', '6768-6')`;
  const isEgfIndexed = `${code} = '33914-3' AND ${unit} = 'mL/min/{1.73_m2}'`;
  const isGlobulinGPerL = `${isGlobulin} AND ${unit} = 'g/L'`;
  const isCanonicalMassUnit = `${code} IN ('10834-0', '1751-7', '2885-2', '718-7', '786-4') AND ${unit} = 'g/dL'`;
  const isEnzymeUnit = `${isEnzyme} AND ${unit} IN ('U/L', '[iU]/L')`;
  const isCanonical = `(${isHba1cPercent}) OR (${isCanonicalMassUnit}) OR (${isEnzymeUnit}) OR (${isEgfIndexed})`;
  const incompatible = `(${code} = '4548-4' AND ${unit} <> '%') OR (${code} = '33914-3' AND ${unit} = 'mL/min')`;
  return [
    `CASE
      WHEN ${isGlobulin} AND ${unit} IN ('g/L', 'g/dL') THEN 'g/dL'
      WHEN ${isHba1cPercent} THEN '%'
      WHEN ${isCanonicalMassUnit} THEN 'g/dL'
      WHEN ${isEnzymeUnit} THEN 'U/L'
      WHEN ${isEgfIndexed} THEN 'mL/min/{1.73_m2}'
      ELSE CAST(NULL AS VARCHAR)
    END AS "CANONICAL_UNIT"`,
    `CASE
      WHEN ${isGlobulinGPerL} AND ${value} IS NOT NULL THEN CAST(${value} / 10 AS VARCHAR)
      WHEN ${isCanonical} THEN CAST(${valueColumn} AS VARCHAR)
      ELSE CAST(NULL AS VARCHAR)
    END AS "CANONICAL_VALUE"`,
    `CASE WHEN ${unitMissing} THEN 'missing' `
      + `WHEN ${isGlobulinGPerL} AND ${value} IS NULL THEN 'conversion_failed' `
      + `WHEN ${isGlobulinGPerL} THEN 'converted' `
      + `WHEN ${isCanonical} THEN 'canonical' `
      + `WHEN ${incompatible} THEN 'incompatible' `
      + `ELSE 'unmapped' END AS "UNIT_NORMALIZATION_STATUS"`,
  ];
}
