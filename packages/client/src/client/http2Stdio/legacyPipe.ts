import type { Writable } from 'node:stream';

import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/core-internal';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/core-internal';

import type { InboxEvent, PipeInbox } from './inbox';

/**
 * Legacy newline-JSON transport over the pipes the facade already owns.
 *
 * Used when framing negotiation settles on legacy STDIO: the process stays alive and the pipes stay open, so the
 * connection continues on the running child instead of restarting it (SEP `Fallback to 2025-11-25`).
 */
export class LegacyPipeTransport implements Transport {
    private _closed = false;
    private _pumping = false;

    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;

    constructor(
        private readonly _inbox: PipeInbox,
        private readonly _output: Writable
    ) {}

    async start(): Promise<void> {
        this._pumping = true;
        void this._pump();
    }

    async send(message: JSONRPCMessage): Promise<void> {
        if (this._closed) return;
        const line = serializeMessage(message);
        await new Promise<void>((resolve, reject) => {
            this._output.write(line, error => (error ? reject(error) : resolve()));
        });
    }

    async close(): Promise<void> {
        if (this._closed) return;
        this._closed = true;
        this._pumping = false;
        this.onclose?.();
    }

    private async _pump(): Promise<void> {
        while (this._pumping) {
            let event: InboxEvent;
            try {
                event = await this._inbox.readEvent(Number.POSITIVE_INFINITY);
            } catch (error) {
                this.onerror?.(error as Error);
                return;
            }
            if (event.kind === 'closed') {
                this._pumping = false;
                this.onclose?.();
                return;
            }
            if (event.kind !== 'line') continue;
            let message: JSONRPCMessage;
            try {
                message = deserializeMessage(event.line.toString('utf8').replace(/\r$/, ''));
            } catch (error) {
                // Same posture as the stock stdio transport: non-JSON lines are ignored, schema failures reported.
                if (error instanceof SyntaxError) continue;
                this.onerror?.(error as Error);
                continue;
            }
            this.onmessage?.(message);
        }
    }
}
