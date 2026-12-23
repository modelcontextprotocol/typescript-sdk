import type { SuiteCase } from './load.ts';

const KNOWN = new Set([
    // JSON.parse has rounded these numbers before the validator sees them.
    ...[
        'maximum integer comparison > just above the maximum is invalid',
        'float comparison with high precision > below the exclusive maximum is valid',
        'minimum integer comparison > just below the minimum is invalid',
        'float comparison with high precision on negative numbers > above the exclusive minimum is valid',
        'enum comparison with high precision > a slightly smaller decimal is invalid',
        'enum comparison with high precision > a slightly larger decimal is invalid',
        'const comparison with high precision > a slightly smaller decimal is invalid',
        'const comparison with high precision > a slightly larger decimal is invalid',
        'uniqueItems comparison with high precision > distinct high-precision decimals are unique',
        'uniqueItems comparison with high precision > arrays containing distinct decimals are unique',
        'uniqueItems comparison with high precision > objects containing distinct decimals are unique'
    ].map(test => `optional/bignum.json > ${test}`),

    // Draft-07 only. contentMediaType and contentEncoding are annotations, as 2020-12 requires.
    ...[
        'validation of string-encoded content based on media type > an invalid JSON document',
        'validation of binary string-encoding > an invalid base64 string (% is not a valid character)',
        'validation of binary-encoded media type documents > a validly-encoded invalid JSON document',
        'validation of binary-encoded media type documents > an invalid base64 string that is valid JSON'
    ].map(test => `optional/content.json > ${test}`)
]);

/** The optional tests among `cases` that are expected to fail. */
export function knownFailures(cases: SuiteCase[]): string[] {
    return cases
        .filter(c => c.tier !== 'required')
        .flatMap(c => c.tests.map(test => `${c.file} > ${c.description} > ${test.description}`))
        .filter(id => KNOWN.has(id));
}
