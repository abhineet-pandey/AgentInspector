import { RedactionResult } from "./types";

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
  try {
    const inlineCaseInsensitive = pattern.startsWith("(?i)");
    const source = inlineCaseInsensitive ? pattern.slice(4) : pattern;
    const flags = inlineCaseInsensitive ? "gi" : "g";
    return new RegExp(source, flags);
  } catch {
    return undefined;
  }
}
