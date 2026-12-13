/**
 * Compiling and checking regex patterns that users supply (custom security rules,
 * redaction patterns). One place, so every feature accepts the same syntax.
 *
 * Supported syntax: a JavaScript regex source, optionally prefixed with "(?i)" for a
 * case-insensitive match (JavaScript has no inline flags, so the prefix is translated).
 */

const INLINE_CASE_INSENSITIVE = "(?i)";

/** Compiles `pattern` with `flags` (plus "i" for a "(?i)" prefix); undefined if invalid. */
export function compileUserRegex(pattern: string, flags = "g"): RegExp | undefined {
  try {
    const caseInsensitive = pattern.startsWith(INLINE_CASE_INSENSITIVE);
    const source = caseInsensitive ? pattern.slice(INLINE_CASE_INSENSITIVE.length) : pattern;
    const allFlags = caseInsensitive && !flags.includes("i") ? `${flags}i` : flags;
    return new RegExp(source, allFlags);
  } catch {
    return undefined;
  }
}

/**
 * Why `pattern` should not be accepted, or undefined if it is fine. Rejects patterns that
 * do not compile, empty patterns, patterns that match the empty string (they would match
 * everywhere), and the classic catastrophic-backtracking shape of a quantified group that
 * itself ends in a quantifier, such as (a+)+ or (\w*)*, which can freeze the extension host.
 */
export function validateUserRegex(pattern: string): string | undefined {
  if (!pattern.trim()) {
    return "Pattern is empty.";
  }
  const regex = compileUserRegex(pattern, "");
  if (!regex) {
    return "Pattern is not a valid regular expression.";
  }
  if (regex.test("")) {
    return "Pattern matches empty text, so it would match everywhere.";
  }
  if (/\((?:\?:)?[^()]*[+*}]\)\s*[+*{]/.test(pattern)) {
    return "Pattern has a nested quantifier such as (a+)+, which can take exponential time on some input.";
  }
  return undefined;
}
