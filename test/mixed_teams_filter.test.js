const { test } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeCategory, normalizeOfficialResultItem, applyFilters } = require("../extract_individual_matches");

test("selecting Mixed Teams retains actual 3378 team results and their scorecards", () => {
  const matches = require("./fixtures/3378-team.json").map(normalizeOfficialResultItem);
  for (const category of ["Mixed Teams", "Mixed Team"]) {
    const filters = normalizeCategory(category);
    assert.equal(filters.gender, "mixed");
    assert.equal(filters.discipline, "teams");
    const result = applyFilters(matches, { category, gender: filters.gender, discipline: filters.discipline }, {});
    assert.equal(result.length, 1);
    assert.equal(result[0].singles.length, 4);
  }
});

test("mixed doubles remains separate from mixed team results", () => {
  const filters = normalizeCategory("Mixed Doubles");
  assert.equal(filters.discipline, "mixed");
  const matches = require("./fixtures/3378-team.json").map(normalizeOfficialResultItem);
  assert.equal(applyFilters(matches, { category: "Mixed Doubles", gender: filters.gender, discipline: filters.discipline }, {}).length, 0);
});
