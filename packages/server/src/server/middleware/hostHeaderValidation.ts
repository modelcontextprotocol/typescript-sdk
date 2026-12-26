export function normalizeHostname(hostname: string): string {
    return hostname.length > 1 && hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
}

export type HostHeaderValidationResult =
    | { ok: true; hostname: string }
    | {
          ok: false;
          errorCode: 'missing_host' | 'invalid_host_header' | 'invalid_host';
          message: string;
          hostHeader?: string;
          hostname?: string;
      };

/**
 * Whether `hostname` is on the allowlist. Callers pass the parsed hostname
 * already run through `normalizeHostname` exactly once, so it is not
 * normalized again here — a second pass would also accept `localhost..`,
 * stripping one dot in the caller and another here. Allowlist entries are
 * normalized (once) so `example.com.` in config matches `example.com`.
 */
export function includesHostname(allowedHostnames: string[], hostname: string): boolean {
    // Untyped callers can pass a lone hostname, or an entry from an unset environment variable.
    return [allowedHostnames]
        .flat()
        .some(allowed => typeof allowed === 'string' && normalizeHostname(allowed).toLowerCase() === hostname.toLowerCase());
}

/**
 * Parse and validate a `Host` header against an allowlist of hostnames (port-agnostic).
 *
 * - Input host header may include a port (e.g. `localhost:3000`) or IPv6 brackets (e.g. `[::1]:3000`).
 * - Allowlist items should be hostnames only (no ports). For IPv6, include brackets (e.g. `[::1]`).
 */
export function validateHostHeader(hostHeader: string | null | undefined, allowedHostnames: string[]): HostHeaderValidationResult {
    if (!hostHeader) {
        return { ok: false, errorCode: 'missing_host', message: 'Missing Host header' };
    }

    // Use URL API to parse hostname (handles IPv4, IPv6, and regular hostnames)
    let hostname: string;
    try {
        hostname = normalizeHostname(new URL(`http://${hostHeader}`).hostname);
    } catch {
        return { ok: false, errorCode: 'invalid_host_header', message: `Invalid Host header: ${hostHeader}`, hostHeader };
    }

    if (!includesHostname(allowedHostnames, hostname)) {
        return { ok: false, errorCode: 'invalid_host', message: `Invalid Host: ${hostname}`, hostHeader, hostname };
    }

    return { ok: true, hostname };
}

/**
 * Convenience allowlist for `localhost` DNS rebinding protection.
 */
export function localhostAllowedHostnames(): string[] {
    return ['localhost', '127.0.0.1', '[::1]'];
}

/**
 * Web-standard `Request` helper for DNS rebinding protection.
 * @example
 * ```ts source="./hostHeaderValidation.examples.ts#hostHeaderValidationResponse_basicUsage"
 * const result = validateHostHeader(req.headers.get('host'), ['localhost']);
 * ```
 */
export function hostHeaderValidationResponse(req: Request, allowedHostnames: string[]): Response | undefined {
    const result = validateHostHeader(req.headers.get('host'), allowedHostnames);
    if (result.ok) return undefined;

    return Response.json(
        {
            jsonrpc: '2.0',
            error: {
                code: -32_000,
                message: result.message
            },
            id: null
        },
        {
            status: 403,
            headers: { 'Content-Type': 'application/json' }
        }
    );
}
