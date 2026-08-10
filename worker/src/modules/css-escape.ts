/**
 * CSS escaping helpers for Playwright selectors built in Node.
 *
 * These are the subset of CSS.escape needed for the worker to build id and
 * attribute-value selectors.  The implementation is based on the well-known
 * CSS.escape polyfill (MIT license, Mathias Bynens).
 *
 * Browser-context code should continue to use the native `CSS.escape()` global.
 */

/**
 * Escape a value for use as an identifier in a CSS selector (e.g. after `#`).
 * Mirrors the browser `CSS.escape()` algorithm.
 */
export function cssEscapeIdentifier(value: string): string {
  const length = value.length;
  let index = -1;
  let codeUnit: number;
  let result = '';
  const firstCodeUnit = value.charCodeAt(0);

  while (++index < length) {
    codeUnit = value.charCodeAt(index);

    // Null is replaced with the replacement character.
    if (codeUnit === 0x0000) {
      result += '\uFFFD';
      continue;
    }

    if (
      (codeUnit >= 0x0001 && codeUnit <= 0x001F) ||
      codeUnit === 0x007F ||
      (index === 0 && codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
      (index === 1 && codeUnit >= 0x0030 && codeUnit <= 0x0039 && firstCodeUnit === 0x002D)
    ) {
      result += '\\' + codeUnit.toString(16) + ' ';
      continue;
    }

    if (index === 0 && length === 1 && codeUnit === 0x002D) {
      result += '\\' + value.charAt(index);
      continue;
    }

    if (
      codeUnit >= 0x0080 ||
      codeUnit === 0x002D ||
      codeUnit === 0x005F ||
      (codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
      (codeUnit >= 0x0041 && codeUnit <= 0x005A) ||
      (codeUnit >= 0x0061 && codeUnit <= 0x007A)
    ) {
      result += value.charAt(index);
      continue;
    }

    result += '\\' + value.charAt(index);
  }

  return result;
}

/**
 * Escape a value for use inside a double-quoted CSS attribute selector string.
 * Only `"`, `\`, and line-break characters need to be escaped.
 *
 * Example: `input[type="radio"][name="${cssEscapeAttributeValue(name)}"]`
 */
export function cssEscapeAttributeValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\\n')
    .replace(/\r/g, '\\\r')
    .replace(/\f/g, '\\\f');
}
