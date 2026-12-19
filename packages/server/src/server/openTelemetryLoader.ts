import type { ProtocolInstrumentation } from '@modelcontextprotocol/core-internal';

import type * as openTelemetryModule from './openTelemetry';

const LOCAL_OPEN_TELEMETRY_MODULE = './openTelemetry';
const PACKAGE_OPEN_TELEMETRY_MODULE = '@modelcontextprotocol/server/' + 'opentelemetry';

let loaded: Promise<ProtocolInstrumentation> | undefined;

/** Loads the optional OpenTelemetry implementation only when a server enables it. */
export function loadDefaultInstrumentation(): Promise<ProtocolInstrumentation> {
    return (loaded ??= load(PACKAGE_OPEN_TELEMETRY_MODULE)
        .catch(async error => {
            try {
                return await load(LOCAL_OPEN_TELEMETRY_MODULE);
            } catch {
                throw error;
            }
        })
        .then(module => module.defaultInstrumentation()));
}

function load(specifier: string): Promise<typeof openTelemetryModule> {
    return import(specifier) as Promise<typeof openTelemetryModule>;
}
