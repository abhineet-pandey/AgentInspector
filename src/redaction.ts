import { RedactionResult } from "./types";

export function redactText(input: string, patterns: string[]): RedactionResult {
  let output = input;
  const redactions: Array<{ pattern: string; count: number }> = [];

  for (const pattern of patterns) {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, "g");
    } catch {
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
