import { afterEach, describe, expect, it, vi } from 'vitest';

import { guardLogger } from '../../src/shared/logger';

describe('guardLogger', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('sends default diagnostics to the console in place when they are emitted', () => {
        const logger = guardLogger(undefined);
        const warn = vi.fn();
        const debug = vi.fn();
        vi.stubGlobal('console', { warn, debug });

        logger.warn?.('w');
        logger.debug?.('d');

        expect(warn).toHaveBeenCalledWith('w');
        expect(debug).toHaveBeenCalledWith('d');
    });

    it('does not swallow what the default console throws', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {
            throw new Error('unexpected warning');
        });
        expect(() => guardLogger(null).warn?.('w')).toThrow('unexpected warning');
    });

    it('can be created without a console global', () => {
        vi.stubGlobal('console', undefined);
        expect(() => guardLogger(undefined)).not.toThrow();
    });

    it('swallows what a supplied logger throws', () => {
        const logger = guardLogger({
            warn: () => {
                throw new Error('sink failed');
            }
        });
        expect(() => logger.warn?.('w')).not.toThrow();
    });
});
