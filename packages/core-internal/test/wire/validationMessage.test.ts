import { expect, test } from 'vitest';

import { CLIENT_INFO_META_KEY } from '../../src/types/constants';
import { rev2026Codec } from '../../src/wire/rev2026-07-28/codec';

test('envelope validation text lists ten issues for a list', () => {
    const icons = Array.from({ length: 200 }, () => 'icon.png');
    const envelope = { [CLIENT_INFO_META_KEY]: { name: 'c', version: '1', icons } };
    expect(rev2026Codec.checkInboundEnvelope({ envelope } as never)?.match(/expected object, received string/g)).toHaveLength(10);
});

test('long result validation text is cut', () => {
    const content = Array.from({ length: 10 }, () => ({}));
    expect(rev2026Codec.decodeResult('tools/call', { resultType: 'complete', content })).toMatchObject({
        kind: 'invalid',
        error: { message: expect.stringMatching(/\(truncated\)$/) }
    });
});
