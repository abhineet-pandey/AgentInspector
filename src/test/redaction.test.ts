import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { DEFAULT_REDACTION_PATTERNS, redactText, redactTextReversible } from "../redaction";

// The shipped defaults, read from package.json so the tests cover what users actually get.
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
const DEFAULT_PATTERNS: string[] = manifest.contributes.configuration.properties["aiTrustLayer.redactionPatterns"].default;

test("default patterns redact API keys regardless of case and quoting", () => {
  for (const input of [
    "api_key=abcdef1234567890",
    "API_KEY: 'abcdef1234567890'",
    'ApiKey = "abcdef1234567890"',
    "TOKEN=abcdefgh12345"
  ]) {
    const result = redactText(input, DEFAULT_PATTERNS);
    assert.ok(result.text.includes("[REDACTED]"), `not redacted: ${input}`);
    assert.ok(!result.text.includes("abcdef1234567890"), `secret survived: ${result.text}`);
  }
});

test("default patterns redact private key headers", () => {
  const result = redactText("-----BEGIN RSA PRIVATE KEY-----\nMIIE...", DEFAULT_PATTERNS);
  assert.ok(result.text.startsWith("[REDACTED]"));
});

test("code fallback patterns match the package.json defaults", () => {
  assert.deepEqual([...DEFAULT_REDACTION_PATTERNS], DEFAULT_PATTERNS);
});

test("text without secrets is unchanged", () => {
  const input = "const total = items.length; // tokenizer settings";
  const result = redactText(input, DEFAULT_PATTERNS);
  assert.equal(result.text, input);
  assert.deepEqual(result.redactions, []);
});

test("invalid user patterns are skipped instead of throwing", () => {
  const result = redactText("secret=abcdefghij", ["[", "(a+)+$", ...DEFAULT_PATTERNS]);
  assert.ok(result.text.includes("[REDACTED]"));
});

test("reversible redaction restores originals in model output", () => {
  const input = 'const key = "api_key=abcdef1234567890";';
  const redacted = redactTextReversible(input, DEFAULT_PATTERNS);
  assert.equal(redacted.count, 1);
  assert.ok(!redacted.text.includes("abcdef1234567890"));
  const modelOutput = redacted.text.replace("const key", "export const key");
  assert.equal(redacted.restore(modelOutput), 'export const key = "api_key=abcdef1234567890";');
});

test("reversible redaction leaves unknown placeholders alone", () => {
  const redacted = redactTextReversible("nothing secret", DEFAULT_PATTERNS);
  assert.equal(redacted.restore("__AI_REDACTED_9__"), "__AI_REDACTED_9__");
});
