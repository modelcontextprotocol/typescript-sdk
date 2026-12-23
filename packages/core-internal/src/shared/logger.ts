/**
 * Console-compatible sink for local SDK diagnostics.
 *
 * This is separate from MCP protocol logging (`notifications/message`). Every method is
 * optional; diagnostics at an omitted level are discarded. `console` fits as-is; pass an
 * adapter around a structured logger when its methods do not accept console-style arguments.
 */
export type SdkLogger = {
    debug?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
};

// Guards a supplied logger; the default calls the current global console, unguarded.
export function guardLogger(logger: SdkLogger | null | undefined): SdkLogger {
    if (logger === null || logger === undefined) {
        return { debug: (...args) => console.debug(...args), warn: (...args) => console.warn(...args) };
    }
    const target = logger;
    return {
        debug: (...args) => {
            try {
                target.debug?.(...args);
            } catch {
                // A failing diagnostic sink must not fail the SDK call that emitted it.
            }
        },
        warn: (...args) => {
            try {
                target.warn?.(...args);
            } catch {
                // A failing diagnostic sink must not fail the SDK call that emitted it.
            }
        }
    };
}

// A symbol key is readable through Proxy and Object.create wrappers, and a subclass field cannot overwrite it.
const LOGGER = Symbol('sdkLogger');

export function setInstanceLogger(instance: object, logger: SdkLogger | null | undefined): void {
    // Configurable, or a Proxy that wraps the objects it returns throws on this read.
    Object.defineProperty(instance, LOGGER, { value: guardLogger(logger), configurable: true });
}

export function instanceLogger(instance: object): SdkLogger {
    return (instance as { [LOGGER]?: SdkLogger })[LOGGER] ?? guardLogger(undefined);
}
