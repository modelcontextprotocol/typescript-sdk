import type { Server } from './server';

export type RouteHandler = (request: Request) => Promise<Response>;

const reserved: RegExp[] = [];
const routes = new WeakMap<Server, Map<string, RouteHandler>>();

// Routes live on per-request servers, so an extension says up front which paths are worth building one for.
export function reservePaths(pattern: RegExp): void {
    reserved.push(pattern);
}

export function isReserved(request: Request): boolean {
    return ['GET', 'HEAD', 'OPTIONS'].includes(request.method) && reserved.some(pattern => pattern.test(new URL(request.url).pathname));
}

export function addRoute(server: Server, path: string, handler: RouteHandler): void {
    routes.set(server, (routes.get(server) ?? new Map<string, RouteHandler>()).set(path, handler));
}

export function routeFor(server: Server, request: Request): RouteHandler | undefined {
    return routes.get(server)?.get(new URL(request.url).pathname);
}
