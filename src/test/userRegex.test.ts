import * as assert from "node:assert/strict";
import { test } from "node:test";
import { compileUserRegex, validateUserRegex } from "../userRegex";

test("(?i) prefix makes a pattern case-insensitive", () => {
  const regex = compileUserRegex("(?i)api");
  assert.ok(regex);
  assert.ok(regex.test("MY API"));
  assert.ok(regex.flags.includes("i"));
});

test("patterns without the prefix stay case-sensitive", () => {
  const regex = compileUserRegex("api", "");
  assert.ok(regex);
  assert.equal(regex.test("API"), false);
});

test("invalid regex does not compile", () => {
  assert.equal(compileUserRegex("["), undefined);
});

test("validator rejects empty, invalid, match-everything and catastrophic patterns", () => {
  for (const pattern of ["", "[", "a*", "(a+)+$", "(\\w*)*x"]) {
    assert.ok(validateUserRegex(pattern), `accepted: ${pattern}`);
  }
});

test("validator accepts ordinary rules", () => {
  for (const pattern of ["password\\s*[:=]", "(?i)secret", "\\beval\\s*\\(", "-----BEGIN [A-Z ]+-----"]) {
    assert.equal(validateUserRegex(pattern), undefined, `rejected: ${pattern}`);
  }
});
