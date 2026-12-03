import assert from "node:assert/strict";
import test from "node:test";
import { RenphoApiService } from "../src/services/renpho-api.js";
import type { RenphoMeasurement } from "../src/types/renpho.js";

function trendWith(weights: RenphoMeasurement["weight"][]) {
  const api = new RenphoApiService("fixture@example.invalid", "synthetic-only");
  api.getMeasurements = async () =>
    weights.map((weight, i) => ({ id: String(i), time_stamp: i + 1, weight })).reverse();
  return api.getWeightTrend();
}

test("weight trend counts and summarizes only usable readings in chronological order", async () => {
  const trend = await trendWith([0, 70, undefined, -1, Infinity, NaN, 80]);
  assert.ok(trend);
  assert.equal(trend.start_weight, 70);
  assert.equal(trend.end_weight, 80);
  assert.equal(trend.change, 10);
  assert.equal(trend.change_percent, (10 / 70) * 100);
  assert.equal(trend.min_weight, 70);
  assert.equal(trend.max_weight, 80);
  assert.equal(trend.avg_weight, 75);
  assert.equal(trend.measurement_count, 2);
});

test("weight trend treats empty or entirely unusable history as no trend", async () => {
  assert.equal(await trendWith([]), null);
  assert.equal(await trendWith([undefined, 0, -1, Infinity, NaN]), null);
});

test("a positive one-reading history still returns a zero change", async () => {
  const trend = await trendWith([71.5]);
  assert.ok(trend);
  assert.equal(trend.start_weight, 71.5);
  assert.equal(trend.end_weight, 71.5);
  assert.equal(trend.change_percent, 0);
  assert.equal(trend.measurement_count, 1);
});
