const MAX_LENGTH = 8192;

export function validationMessage(error: Error | string): string {
    const text = String(error);
    if (text.length <= MAX_LENGTH) return text;
    // Strict JSON parsers reject half a surrogate pair.
    return text.slice(0, MAX_LENGTH).replace(/[\uD800-\uDBFF]$/, '') + '... (truncated)';
}
