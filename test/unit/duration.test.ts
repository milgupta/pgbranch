import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatAge, parseDuration } from "../../src/duration.ts";

describe("parseDuration", () => {
  it("parses each unit", () => {
    assert.equal(parseDuration("45s"), 45_000);
    assert.equal(parseDuration("30m"), 1_800_000);
    assert.equal(parseDuration("12h"), 43_200_000);
    assert.equal(parseDuration("7d"), 604_800_000);
    assert.equal(parseDuration("2w"), 1_209_600_000);
  });

  it("rejects anything else", () => {
    for (const bad of ["", "7", "d", "7 days", "-1d", "1.5d", "0d", "7D", "1y"]) {
      assert.throws(() => parseDuration(bad), /invalid duration/, bad);
    }
  });
});

describe("formatAge", () => {
  it("uses the two largest units", () => {
    assert.equal(formatAge(0), "0s");
    assert.equal(formatAge(59_000), "59s");
    assert.equal(formatAge(60_000), "1m");
    assert.equal(formatAge(3_600_000 + 5 * 60_000), "1h 5m");
    assert.equal(formatAge(3 * 86_400_000 + 4 * 3_600_000), "3d 4h");
    assert.equal(formatAge(2 * 86_400_000), "2d");
    assert.equal(formatAge(-5), "0s");
  });
});
