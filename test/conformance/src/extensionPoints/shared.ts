/** The parts of the SEP-3371 conformance fixture that the server and the client share. */
import * as z from 'zod/v4';

export const OUTER = 'com.example/outer';
export const INNER = 'com.example/inner';
export const ECHO = 'com.example/echo';
export const EVENT = 'com.example/event';
export const REPORT = 'com.example/report';
export const TOOL = 'test_extension_points';
export const ECHO_ERROR = 3371;

const TRACE = 'com.example/trace';

export interface Payload {
    [key: string]: unknown;
    _meta?: Record<string, unknown>;
}

export const TextSchema = z.looseObject({ text: z.string() });

export const log: string[] = [];
export const events: unknown[] = [];

export function seeded<T extends object>(payload: T): T & { _meta: Record<string, unknown> } {
    return { ...payload, _meta: { [TRACE]: [], 'com.example/keep': { nested: ['value'] }, 'com.example/remove': true } };
}

export function isTraced(payload: Payload | undefined): payload is Payload {
    return Array.isArray(payload?._meta?.[TRACE]);
}

function editMeta(payload: Payload): Payload {
    const _meta: Record<string, unknown> = { ...payload._meta, 'com.example/added': true };
    delete _meta['com.example/remove'];
    return { ...payload, _meta };
}

/** What `layer` does to any params or result that pass through it. */
export function mark(layer: string, payload: Payload): Payload {
    const trace = payload._meta?.[TRACE];
    if (!Array.isArray(trace)) return payload;
    const traced = { ...payload, _meta: { ...payload._meta, [TRACE]: [...trace, layer] } };
    if (layer !== 'outer-2') return traced;
    const edited = editMeta(traced);
    if (Array.isArray(edited.content)) edited.content = edited.content.map(block => editMeta(block));
    if (typeof edited.text === 'string' && edited.text.startsWith('rewrite')) edited.text += '!';
    return edited;
}

export async function aroundRequest<R extends { method: string; params?: Payload }>(
    layer: string,
    request: R,
    peerSettings: unknown,
    next: (request: R) => Promise<Payload>
): Promise<Payload> {
    if (!isTraced(request.params)) return next(request);
    const { text } = request.params;
    try {
        const params = mark(layer, request.params);
        if (layer === 'outer-2') {
            if (text === 'early') return seeded({ resultType: 'complete', text: 'returned early' });
            params._meta = { ...params._meta, 'com.example/peer': peerSettings };
        }
        const result = await next({ ...request, params });
        if (result.resultType === 'input_required') log.push(`${layer}:input_required`);
        return mark(layer, result);
    } catch (error) {
        if ((error as { code?: unknown }).code === ECHO_ERROR) log.push(`${layer}:error`);
        throw error;
    } finally {
        if (request.method === ECHO) log.push(`${layer}:${text}`);
    }
}

export async function aroundNotification<N extends { method: string; params?: Payload }>(
    layer: string,
    notification: N,
    next: (notification: N) => Promise<void>
): Promise<void> {
    if (!isTraced(notification.params)) return next(notification);
    if (layer === 'outer-2' && notification.params.text === 'suppress') return;
    if (notification.method === 'notifications/progress') log.push(`${layer}:progress`);
    return next({ ...notification, params: mark(layer, notification.params) });
}
