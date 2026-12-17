import type { InboundLadderRejection } from '@modelcontextprotocol/core-internal';

import type { Server } from './server';

// Requiring `Mcp-Name` on `events/*` is the Events extension's rule, so a server's own handlers accept requests without it.
const EVENTS_SERVER = Symbol.for('mcp.events.server');

export function markEventsServer(server: Server): void {
    Object.defineProperty(server, EVENTS_SERVER, { value: true });
}

export function requiresEventsNameHeader(server: Server): boolean {
    return EVENTS_SERVER in server;
}

export function isMissingEventsName(method: string, rejection: InboundLadderRejection): boolean {
    return method.startsWith('events/') && rejection.cell === 'name-header-missing';
}
