import test from "node:test";
import assert from "node:assert/strict";
import { formatDate, formatMeasurementList } from "../src/utils/formatting.js";
import type { RenphoMeasurement } from "../src/types/renpho.js";

for (const count of [0, 1, 20, 21, 100, 500]) {
  test(`formatMeasurementList renders all ${count} selected measurements`, () => {
    const measurements: RenphoMeasurement[] = Array.from(
      { length: count },
      (_, index) => ({
        id: `measurement-${index}`,
        time_stamp: 1_735_732_800 - index * 86_400,
        weight: 70 + index / 10,
        bodyfat: 20,
        muscle: 40,
        bmi: 22,
        user_id: `user-${index}`,
        scale_user_id: `scale-${index}`,
      }),
    );
    const original = structuredClone(measurements);

    const text = formatMeasurementList(measurements);

    assert.deepEqual(
      measurements,
      original,
      "formatting must not mutate the selected history",
    );

    if (count === 0) {
      assert.equal(text, "No measurements found.");
      return;
    }

    assert.ok(text.startsWith(`**Recent Measurements (${count})**\n\n`));
    const rows = text
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .slice(1);
    const expectedRows = measurements.map((measurement) => {
      const date = new Date(measurement.time_stamp * 1000).toLocaleDateString("en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
      });
      return `| ${date} | ${measurement.weight.toFixed(1)} kg | 20.0% | 40.0% | 22.0 | ${measurement.user_id} | ${measurement.scale_user_id} |`;
    });

    assert.equal(rows.length, count);
    assert.deepEqual(
      rows,
      expectedRows,
      "every row must appear exactly once in input order",
    );
    assert.ok(
      text.endsWith(`${expectedRows[count - 1]}\n`),
      "the final selected row must be present",
    );
    assert.doesNotMatch(text, /more measurements/);
  });
}

test("history retains the calendar year without the clock around New Year", () => {
  const before = new Date(2025, 11, 31, 23, 30).getTime() / 1000;
  const after = new Date(2026, 0, 1, 0, 30).getTime() / 1000;
  const text = formatMeasurementList([
    { id: "after", time_stamp: after, weight: 71 },
    { id: "before", time_stamp: before, weight: 70 },
  ]);
  const dates = text.split("\n")
    .filter((line) => line.startsWith("| "))
    .slice(1)
    .map((line) => line.split("|")[1].trim());

  assert.deepEqual(dates, ["Jan 1, 2026", "Dec 31, 2025"]);
  assert.match(formatDate(before), /Dec 31, 2025.*11:30 PM/);
  assert.match(formatDate(after), /Jan 1, 2026.*12:30 AM/);
});

test("history says when it stopped at the limit, and only then", () => {
  const measurements: RenphoMeasurement[] = [3, 2, 1].map((day) => ({
    id: String(day),
    time_stamp: 1_735_732_800 + day * 86_400,
    weight: 70,
  }));

  assert.match(
    formatMeasurementList(measurements, 3),
    /newest 3 readings.*older readings.*may be missing/,
  );
  assert.match(formatMeasurementList(measurements, 3.5), /older readings/);
  assert.doesNotMatch(formatMeasurementList(measurements, 4), /older readings/);
  assert.equal(formatMeasurementList([], 1), "No measurements found.");
});
