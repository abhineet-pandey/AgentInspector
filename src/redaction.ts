import { RedactionResult } from "./types";
import { compileUserRegex } from "./userRegex";

/**
 * Same list as the aiTrustLayer.redactionPatterns default in package.json (a test keeps them
 * in sync). Used when the setting cannot be read, so redaction never silently turns off.
 */
export const DEFAULT_REDACTION_PATTERNS: readonly string[] = [
  "(?i)api[_-]?key\\s*[:=]\\s*[\"']?[A-Za-z0-9_\\-]{12,}",
  "(?i)secret\\s*[:=]\\s*[\"']?[A-Za-z0-9_\\-]{8,}",
  "(?i)token\\s*[:=]\\s*[\"']?[A-Za-z0-9_\\-]{8,}",
  "(?i)-----BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY-----"
];

export function redactText(input: string, patterns: string[]): RedactionResult {
  let output = input;
  const redactions: Array<{ pattern: string; count: number }> = [];

  for (const pattern of patterns) {
    const regex = compileRedactionPattern(pattern);
    if (!regex) {
      continue;
    }

    let count = 0;
    output = output.replace(regex, () => {
      count += 1;
      return "[REDACTED]";
    });

    if (count > 0) {
      redactions.push({ pattern, count });
    }
  }

  return {
    originalLength: input.length,
    redactedLength: output.length,
    redactions,
    text: output
  };
}

function compileRedactionPattern(pattern: string): RegExp | undefined {
  return compileUserRegex(pattern, "g");
}

export interface ReversibleRedaction {
  /** The text with each match replaced by a numbered placeholder. */
  text: string;
  /** How many matches were replaced. */
  count: number;
  /** Puts the original values back wherever their placeholders appear in `output`. */
  restore: (output: string) => string;
}

/**
 * Like redactText, but each match gets its own placeholder (e.g. __AI_REDACTED_1__) and the
 * originals are kept locally, so text that comes back from a model can be restored. Used when
 * the model's reply is written back into the user's file: otherwise "[REDACTED]" would replace
 * the real values there.
 */
export function redactTextReversible(input: string, patterns: string[]): ReversibleRedaction {
  const originals: string[] = [];
  let output = input;

  for (const pattern of patterns) {
    const regex = compileRedactionPattern(pattern);
    if (!regex) {
      continue;
    }
    output = output.replace(regex, (match) => {
      originals.push(match);
      return placeholder(originals.length);
    });
  }

  // A later pattern can match text that already holds an earlier placeholder, so restore
  // recursively. A stored original only contains lower-numbered placeholders, so this ends.
  const restore = (text: string): string =>
    text.replace(/__AI_REDACTED_(\d+)__/g, (whole, n: string) => {
      const original = originals[Number(n) - 1];
      return original === undefined ? whole : restore(original);
    });

  return { text: output, count: originals.length, restore };
}

function placeholder(n: number): string {
  return `__AI_REDACTED_${n}__`;
}
