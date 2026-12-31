import { constants } from 'node:buffer';

import { ReadBuffer, serializeMessage, STDIO_DEFAULT_MAX_BUFFER_SIZE } from '../../src/shared/stdio';
import type { JSONRPCMessage } from '../../src/types/index';

const testMessage: JSONRPCMessage = {
    jsonrpc: '2.0',
    method: 'foobar'
};

test('should have no messages after initialization', () => {
    const readBuffer = new ReadBuffer();
    expect(readBuffer.readMessage()).toBeNull();
});

test('should only yield a message after a newline', () => {
    const readBuffer = new ReadBuffer();

    readBuffer.append(Buffer.from(JSON.stringify(testMessage)));
    expect(readBuffer.readMessage()).toBeNull();

    readBuffer.append(Buffer.from('\n'));
    expect(readBuffer.readMessage()).toEqual(testMessage);
    expect(readBuffer.readMessage()).toBeNull();
});

test('should be reusable after clearing', () => {
    const readBuffer = new ReadBuffer();

    readBuffer.append(Buffer.from('foobar'));
    readBuffer.clear();
    expect(readBuffer.readMessage()).toBeNull();

    readBuffer.append(Buffer.from(JSON.stringify(testMessage)));
    readBuffer.append(Buffer.from('\n'));
    expect(readBuffer.readMessage()).toEqual(testMessage);
});

test('should count a string chunk in bytes towards the max size', () => {
    const readBuffer = new ReadBuffer({ maxBufferSize: 4 });

    readBuffer.append('éé');
    expect(() => readBuffer.append('a')).toThrow(/ReadBuffer exceeded maximum size/);
});

test('should reject a chunk that is neither bytes nor a string', () => {
    expect(() => new ReadBuffer().append(testMessage as unknown as Buffer)).toThrow(TypeError);
});

test('should throw once for a line too long for a string, then read the next message', () => {
    const readBuffer = new ReadBuffer({ maxBufferSize: Infinity });
    const lineLength = constants.MAX_STRING_LENGTH + 1;
    const rest = '\n' + serializeMessage(testMessage);
    const chunk = Buffer.alloc(lineLength + rest.length);
    chunk.write(rest, lineLength);
    readBuffer.append(chunk);

    expect(() => readBuffer.readMessage()).toThrow(/Cannot create a string longer than/);
    expect(readBuffer.readMessage()).toEqual(testMessage);
    expect(readBuffer.readMessage()).toBeNull();
}, 30_000);

describe('messages split across chunks', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    function readInChunks(stream: Buffer, chunkSize: number, readBuffer = new ReadBuffer()): JSONRPCMessage[] {
        const messages: JSONRPCMessage[] = [];
        for (let offset = 0; offset < stream.length; offset += chunkSize) {
            readBuffer.append(stream.subarray(offset, offset + chunkSize));
            for (let message = readBuffer.readMessage(); message; message = readBuffer.readMessage()) {
                messages.push(message);
            }
        }
        return messages;
    }

    test('should yield the same messages for every chunk size', () => {
        const longMessage: JSONRPCMessage = { ...testMessage, params: { text: 'héllo 🌍 '.repeat(10) } };
        const stream = Buffer.from(JSON.stringify(longMessage) + '\r\nnot json\n' + serializeMessage(testMessage).repeat(2));

        for (let chunkSize = 1; chunkSize <= stream.length; chunkSize++) {
            expect(readInChunks(stream, chunkSize)).toEqual([longMessage, testMessage, testMessage]);
        }
    });

    test('should count only unread bytes towards the max size', () => {
        const line = serializeMessage(testMessage);
        const readBuffer = new ReadBuffer({ maxBufferSize: line.length });

        expect(readInChunks(Buffer.from(line.repeat(2)), 1, readBuffer)).toEqual([testMessage, testMessage]);
    });

    test('should not recopy a large message for every chunk', () => {
        const largeMessage: JSONRPCMessage = { ...testMessage, params: { text: 'x'.repeat(256 * 1024) } };
        const stream = Buffer.from(serializeMessage(largeMessage));
        const allocators = [vi.spyOn(Buffer, 'allocUnsafe'), vi.spyOn(Buffer, 'concat')];

        expect(readInChunks(stream, 1024)).toEqual([largeMessage]);

        const allocatedBytes = allocators.flatMap(spy => spy.mock.results).reduce((total, { value }) => total + value.length, 0);
        expect(allocatedBytes).toBeLessThan(5 * stream.length);
    });
});

describe('non-JSON line filtering', () => {
    test('should skip empty lines', () => {
        const readBuffer = new ReadBuffer();
        readBuffer.append(Buffer.from('\n\n' + JSON.stringify(testMessage) + '\n\n'));

        expect(readBuffer.readMessage()).toEqual(testMessage);
        expect(readBuffer.readMessage()).toBeNull();
    });

    test('should skip non-JSON lines before a valid message', () => {
        const readBuffer = new ReadBuffer();
        readBuffer.append(Buffer.from('Debug: Starting server\n' + 'Warning: Something happened\n' + JSON.stringify(testMessage) + '\n'));

        expect(readBuffer.readMessage()).toEqual(testMessage);
        expect(readBuffer.readMessage()).toBeNull();
    });

    test('should skip non-JSON lines interleaved with multiple valid messages', () => {
        const readBuffer = new ReadBuffer();
        const message1: JSONRPCMessage = { jsonrpc: '2.0', method: 'method1' };
        const message2: JSONRPCMessage = { jsonrpc: '2.0', method: 'method2' };

        readBuffer.append(
            Buffer.from(
                'Debug line 1\n' +
                    JSON.stringify(message1) +
                    '\n' +
                    'Debug line 2\n' +
                    'Another non-JSON line\n' +
                    JSON.stringify(message2) +
                    '\n'
            )
        );

        expect(readBuffer.readMessage()).toEqual(message1);
        expect(readBuffer.readMessage()).toEqual(message2);
        expect(readBuffer.readMessage()).toBeNull();
    });

    test('should preserve incomplete JSON at end of buffer until completed', () => {
        const readBuffer = new ReadBuffer();
        readBuffer.append(Buffer.from('{"jsonrpc": "2.0", "method": "test"'));
        expect(readBuffer.readMessage()).toBeNull();

        readBuffer.append(Buffer.from('}\n'));
        expect(readBuffer.readMessage()).toEqual({ jsonrpc: '2.0', method: 'test' });
    });

    test('should skip lines with unbalanced braces', () => {
        const readBuffer = new ReadBuffer();
        readBuffer.append(Buffer.from('{incomplete\n' + 'incomplete}\n' + JSON.stringify(testMessage) + '\n'));

        expect(readBuffer.readMessage()).toEqual(testMessage);
        expect(readBuffer.readMessage()).toBeNull();
    });

    test('should skip lines that look like JSON but fail to parse', () => {
        const readBuffer = new ReadBuffer();
        readBuffer.append(Buffer.from('{invalidJson: true}\n' + JSON.stringify(testMessage) + '\n'));

        expect(readBuffer.readMessage()).toEqual(testMessage);
        expect(readBuffer.readMessage()).toBeNull();
    });

    test('should tolerate leading/trailing whitespace around valid JSON', () => {
        const readBuffer = new ReadBuffer();
        const message: JSONRPCMessage = { jsonrpc: '2.0', method: 'test' };
        readBuffer.append(Buffer.from('  ' + JSON.stringify(message) + '  \n'));

        expect(readBuffer.readMessage()).toEqual(message);
    });

    test('should still throw on valid JSON that fails schema validation', () => {
        const readBuffer = new ReadBuffer();
        readBuffer.append(Buffer.from('{"not": "a jsonrpc message"}\n'));

        expect(() => readBuffer.readMessage()).toThrow();
    });
});

describe('buffer size limit', () => {
    test('should throw when buffer exceeds default max size', () => {
        const readBuffer = new ReadBuffer();
        const chunkSize = 1024 * 1024; // 1 MB
        const chunk = Buffer.alloc(chunkSize);
        const chunksToFill = Math.floor(STDIO_DEFAULT_MAX_BUFFER_SIZE / chunkSize);
        for (let i = 0; i < chunksToFill; i++) {
            readBuffer.append(chunk);
        }
        expect(() => readBuffer.append(chunk)).toThrow(/ReadBuffer exceeded maximum size/);
    });

    test('should throw when buffer exceeds custom max size', () => {
        const readBuffer = new ReadBuffer({ maxBufferSize: 100 });
        readBuffer.append(Buffer.alloc(50));
        expect(() => readBuffer.append(Buffer.alloc(51))).toThrow(/ReadBuffer exceeded maximum size/);
    });

    test('should clear buffer before throwing on overflow', () => {
        const readBuffer = new ReadBuffer({ maxBufferSize: 100 });
        readBuffer.append(Buffer.alloc(50));
        expect(() => readBuffer.append(Buffer.alloc(51))).toThrow();

        // Buffer should be cleared — can append again
        readBuffer.append(Buffer.alloc(50));
        // And read messages normally
        expect(readBuffer.readMessage()).toBeNull();
    });

    test('should allow appending up to exactly the max size', () => {
        const readBuffer = new ReadBuffer({ maxBufferSize: 100 });
        // Should not throw — exactly at limit
        expect(() => readBuffer.append(Buffer.alloc(100))).not.toThrow();
    });

    test('should work with no options (backwards compatible)', () => {
        const readBuffer = new ReadBuffer();
        // Small append should always work
        readBuffer.append(Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'ping' }) + '\n'));
        expect(readBuffer.readMessage()).not.toBeNull();
    });
});
