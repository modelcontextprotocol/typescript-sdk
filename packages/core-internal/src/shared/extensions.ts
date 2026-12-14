/**
 * The rules server and client extensions share: unique ids, dependencies on
 * other extensions, and checked handler registration. `McpServer` and
 * `Client` set extensions up with these, so both sides refuse the same things
 * with the same messages.
 */
import type { JSONObject } from '../types/spec.types.2026-07-28';
import { isCoreRequestReceivedBy, isExtensionReusedRequestMethod, isSpecNotificationMethod, isSpecRequestMethod } from '../wire/codec';

/** What installed extensions add to one server or client, kept off its public surface. */
interface ExtensionState {
    /** Ids of the installed extensions; their capability entries belong to them. */
    readonly owned: ReadonlySet<string>;
    /** Pending while a `setup` is unfinished, and kept when one fails; `connect` waits for it. */
    ready?: Promise<void>;
    /** The extension whose capability entry is being written. */
    writing?: string;
    /** Core capabilities that extensions need, checked at `connect`. */
    readonly required: Array<{ extension: string; capability: string }>;
    readonly capabilities: () => object;
}

const states = new WeakMap<object, ExtensionState>();

/** The extension state of `protocol`, when it installed any extensions. */
export function extensionStateOf(protocol: object): Readonly<ExtensionState> | undefined {
    return states.get(protocol);
}

/** Settles once every extension `setup` on `protocol` has finished; rejects if one failed or lacks a capability it requires. */
export async function extensionsSettled(protocol: object): Promise<void> {
    const ready = states.get(protocol)?.ready;
    if (ready !== undefined) await ready;
    assertRequiredCapabilities(protocol);
}

/** Records that `extension` needs a core `capability`, which the application may enable until `connect`. */
export function requireCapability(protocol: object, extension: string, capability: string): void {
    states.get(protocol)?.required.push({ extension, capability });
}

/** Throws, naming both, when an extension requires a capability that `protocol` does not declare. */
export function assertRequiredCapabilities(protocol: object): void {
    const state = states.get(protocol);
    if (state === undefined) return;
    for (const { extension, capability } of state.required) {
        if ((state.capabilities() as Record<string, unknown>)[capability] === undefined) {
            throw new Error(`Extension "${extension}" requires the "${capability}" capability, which is not enabled`);
        }
    }
}

/** Throws when `capabilities.extensions` sets an installed extension's entry from outside that extension. */
export function assertExtensionCapabilitiesUnowned(protocol: object, capabilities: { extensions?: object }): void {
    const state = states.get(protocol);
    if (state === undefined || capabilities.extensions === undefined) return;
    for (const id of Object.keys(capabilities.extensions)) {
        if (state.owned.has(id) && state.writing !== id) {
            throw new Error(
                `capabilities.extensions["${id}"] belongs to the installed "${id}" extension; set it from the extension with ctx.capability`
            );
        }
    }
}

/** Writes `settings` as the capability entry of extension `id`. */
export function writeExtensionCapability(
    protocol: object,
    id: string,
    settings: JSONObject,
    register: (capabilities: { extensions: Record<string, JSONObject> }) => void
): void {
    const state = states.get(protocol);
    if (state !== undefined) state.writing = id;
    try {
        register({ extensions: { [id]: settings } });
    } finally {
        if (state !== undefined) state.writing = undefined;
    }
}

/**
 * Throws a `TypeError` for a method `use()` and `ctx.use` could never wrap on
 * this side: a core notification, or a core request this side is never sent.
 */
export function assertWrappable(side: 'server' | 'client', method: string): void {
    if (isSpecNotificationMethod(method)) {
        throw new TypeError(`use: "${method}" is a notification; use() wraps requests this ${side} receives`);
    }
    if (isSpecRequestMethod(method) && !isCoreRequestReceivedBy(side, method)) {
        throw new TypeError(`use: this ${side} never receives "${method}"; use() wraps requests this ${side} receives`);
    }
}

/**
 * Installs `extensions` in order, checking ids, `setup` and capability entries
 * first; an async `setup` defers the ones after it, and `connect` waits for them.
 */
export function installExtensions<E extends { readonly id: string; setup(ctx: C): void | PromiseLike<void> }, C>(
    protocol: object,
    extensions: readonly E[],
    capabilities: () => { extensions?: object },
    register: (capabilities: { extensions: Record<string, JSONObject> }) => void,
    contextFor: (id: string, installed: ReadonlySet<string>) => C
): void {
    const ids = uniqueExtensionIds(extensions);
    for (const extension of extensions) {
        if (typeof extension.setup !== 'function') {
            throw new TypeError(`Extension "${String((extension as { id: unknown }).id)}" has no setup`);
        }
    }
    for (const id of ids) {
        if (id in (capabilities().extensions ?? {})) {
            throw new Error(
                `Extension "${id}" is also set in capabilities.extensions; drop that entry and set its settings from the extension with ctx.capability`
            );
        }
    }
    if (ids.size === 0) return;

    const state: ExtensionState = { owned: ids, required: [], capabilities };
    states.set(protocol, state);
    const setUp = (extension: E): void | PromiseLike<void> => {
        writeExtensionCapability(protocol, extension.id, {}, register);
        return extension.setup(contextFor(extension.id, ids));
    };
    let pending: Promise<void> | undefined;
    for (const extension of extensions) {
        if (pending !== undefined) {
            pending = pending.then(() => setUp(extension));
            continue;
        }
        const result = setUp(extension);
        if (isThenable(result)) pending = Promise.resolve(result);
    }
    if (pending !== undefined) {
        state.ready = pending;
        // `connect` reports a failure; nothing else may treat it as unhandled.
        pending.then(
            () => {
                state.ready = undefined;
            },
            () => {}
        );
    }
}

function isThenable(value: unknown): value is PromiseLike<void> {
    return (
        (typeof value === 'object' || typeof value === 'function') &&
        value !== null &&
        typeof (value as { then?: unknown }).then === 'function'
    );
}

/**
 * Returns the extensions' ids, or throws when two share one. Runs before any
 * extension is set up, so a duplicate leaves the server or client untouched,
 * and every `setup` can see the full list.
 */
export function uniqueExtensionIds(extensions: readonly { readonly id: string }[]): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const { id } of extensions) {
        if (ids.has(id)) throw new Error(`Extension "${id}" is listed more than once; pass each extension once`);
        ids.add(id);
    }
    return ids;
}

/**
 * Throws, naming both extensions, when `extension` requires an extension
 * that is not in `installed`. `installed` is the full list, known before any
 * `setup` runs, so the order extensions are listed in doesn't matter.
 */
export function requireExtension(side: 'server' | 'client', installed: ReadonlySet<string>, extension: string, required: string): void {
    if (!installed.has(required)) {
        throw new Error(`Extension "${extension}" requires the "${required}" extension, which this ${side} does not install`);
    }
}

/**
 * The check behind `ctx.setRequestHandler` and `ctx.setNotificationHandler`. It
 * refuses a core method name of any protocol version (except the request names
 * SEP-2663 reuses for the Tasks extension), and a name that already has a
 * request or notification handler, such as another extension's.
 */
export function assertExtensionMethodFree(extension: string, kind: 'request' | 'notification', name: string, hasHandler: boolean): void {
    if (isSpecNotificationMethod(name)) {
        throw new Error(`Extension "${extension}" cannot register "${name}": it is a core notification`);
    }
    if (isSpecRequestMethod(name) && !(kind === 'request' && isExtensionReusedRequestMethod(name))) {
        throw new Error(`Extension "${extension}" cannot register "${name}": it is a core method; wrap it with use() instead`);
    }
    if (hasHandler) {
        throw new Error(`Extension "${extension}" cannot register "${name}": another handler already serves it`);
    }
}
