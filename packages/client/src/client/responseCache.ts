import type { ListToolsResult, Tool } from '@modelcontextprotocol/core-internal';

import type { AuthEpoch } from './authEpoch';

/**
 * Client-side response cache for SEP-2549 (`CacheableResult`) freshness hints.
 *
 * The store is a dumb keyed-value carrier: every freshness, scope and
 * invalidation decision lives in the {@linkcode ClientResponseCache} (the
 * `Client`'s single cache-coordination collaborator). The `stamp` field is
 * mcp.d's re-derivation key — a derived view (e.g. the `name → Tool` index)
 * re-computes only when the backing entry's stamp changes.
 *
 * Reference design: mcp.d `client/cache.d` / `client/client.d` (`CacheStore`,
 * `cachedTool`, `cachedFetch`, `invalidateLogical`).
 */

/** A value or a promise of one. The store interface is async-ready; the in-memory default returns plain values. */
export type MaybePromise<T> = T | Promise<T>;

/** The freshness scope of a cached entry (SEP-2549 `cacheHints.scope`). */
export type CacheScope = 'public' | 'private';

/**
 * Per-call cache disposition for the cacheable verbs (`listTools()` /
 * `listPrompts()` / `listResources()` / `listResourceTemplates()` /
 * `readResource()`):
 *
 * - `'use'` (the default) — serve a still-fresh cached entry without a round
 *   trip; on miss/stale, fetch and write.
 * - `'refresh'` — always fetch (ignore any held entry) and write the fresh
 *   result.
 * - `'bypass'` — fetch without consulting OR writing the cache (the result is
 *   not stored). The `tools/list`-derived index (mirroring / output
 *   validation) is therefore unaffected by a `'bypass'` call.
 */
export type CacheMode = 'use' | 'refresh' | 'bypass';

/**
 * A logical cache address. `params` is the canonical result-affecting params
 * key (`''` for the four list ops, the `uri` for `resources/read`); omitted is
 * equivalent to `''`. `variant` is the exact request `acceptLanguage` string,
 * even when malformed; omitted is the no-preference variant, distinct from every
 * supplied string including `''`. It is deliberately raw rather than
 * negotiated: two preferences that select the same language remain distinct
 * cache variants (SEP-2792). `partition` namespaces the entry by connected-server
 * identity AND per-principal scope: the `Client` writes a JSON-encoded
 * `[serverIdentity, principal]` pair (so a server-controlled `serverInfo`
 * string cannot bleed into the principal slot regardless of what characters
 * it contains). A `'public'`-scoped entry lives at `[serverIdentity, '']`; a
 * `'private'`-scoped entry at `[serverIdentity, cachePartition]`. Omitted is
 * equivalent to `''`.
 */
export interface CacheKey {
    readonly method: string;
    readonly params?: string;
    readonly variant?: string;
    readonly partition?: string;
}

/**
 * One cached response body. `value` is the JSON-serialized result document —
 * a store is a dumb string carrier and persists it verbatim; the cache owns
 * both codec halves. `stamp` is the store-generated monotonically increasing write counter —
 * opaque to callers. Derived views (e.g. a `name → Tool` index) memoize
 * against it and re-derive only when it changes. `expiresAt` (absolute ms
 * epoch, `now + ttlMs`) and `scope` are the client-computed freshness
 * metadata; the store MUST persist them and hand them back on `get` so the
 * read path can decide freshness and gate the shared-partition fallback on
 * `scope === 'public'`.
 */
export interface CacheEntry {
    readonly value: string;
    readonly stamp: number;
    readonly expiresAt?: number;
    readonly scope?: CacheScope;
}

/**
 * The pluggable response-cache store. The interface is intentionally narrow;
 * the in-memory default is the only implementation the SDK ships.
 *
 * Every method is async-ready ({@linkcode MaybePromise}) so a Redis-style
 * store can implement the same interface without a later breaking change; the
 * in-memory default stays synchronous (plain values are valid under
 * `MaybePromise`). The `Client` `await`s every call site.
 *
 * Entries are keyed by `{method, params, variant, partition}` where `variant`
 * is the exact request `acceptLanguage` value and `partition` is the
 * `Client`-derived `[serverIdentity, principal]` JSON pair, so one store
 * instance is safe to share across `Client` instances connected to different
 * servers and/or principals: writes from distinct connections never collide,
 * the shared-partition read fallback is gated on the stored
 * `scope === 'public'`, and `list_changed` / `HEADER_MISMATCH` evictions are
 * scoped to the connected server's two partitions — co-tenants on a shared
 * store are unaffected. The `Client` constructor still allocates a fresh
 * {@linkcode InMemoryResponseCacheStore} per instance by default; supply your
 * own to share or persist.
 */
export interface ResponseCacheStore {
    get(key: CacheKey): MaybePromise<CacheEntry | undefined>;
    /**
     * Writes `entry` under `key` and returns the store-generated stamp the
     * resulting {@linkcode CacheEntry} carries. The store owns the stamp
     * counter; callers do not supply one. The caller owns `expiresAt` and
     * `scope` (the client-computed freshness metadata); the store MUST persist
     * them and hand them back on `get`.
     */
    set(key: CacheKey, entry: { value: string; expiresAt?: number; scope?: CacheScope }): MaybePromise<number>;
    /**
     * Drop the single entry under `key` (no-op if absent). Called for both
     * `notifications/resources/updated` (per-URI) and the `list_changed`
     * notifications (the list singletons live at `{method, params: '', partition}`).
     */
    delete(key: CacheKey): MaybePromise<void>;
    /**
     * Drop every language variant for one `{method, params, partition}` key.
     * Stores SHOULD implement this so list/resource invalidations also remove
     * variants persisted by an earlier client connection. The SDK falls back
     * to deleting variants observed by the current connection when omitted.
     */
    deleteVariants?(key: Omit<CacheKey, 'variant'>): MaybePromise<void>;
    /**
     * Drop every entry for `method` across every partition. The `Client` does
     * NOT call this (its `list_changed` path issues two partition-scoped
     * `delete()` calls so co-tenants on a shared store keep their entries);
     * kept on the interface for callers that want a method-wide bulk-clear.
     */
    evict(method: string): MaybePromise<void>;
    /** Drop every entry (connection reset). */
    clear(): MaybePromise<void>;
}

/** Options for {@linkcode InMemoryResponseCacheStore}. */
export interface InMemoryResponseCacheStoreOptions {
    /**
     * Maximum number of held entries in unbounded keyspaces: `resources/read`
     * URIs and explicit language variants. When inserting a new capped key
     * would exceed this, the oldest such entry (by insertion order) is
     * evicted first. The list-singleton methods (`tools/list`,
     * `prompts/list`, `resources/list`, `resources/templates/list`,
     * `server/discover`) are **exempt for the no-preference variant** — that
     * base entry holds at most one value per partition and backs the
     * `tools/list`-derived index, so an unbounded URI/language working set never
     * displaces it. The default of `512` bounds growth on
     * a long-lived client against template-expanded URIs. `0` disables the
     * bound.
     */
    maxEntries?: number;
}

/**
 * Methods whose entries are exempt from the
 * {@linkcode InMemoryResponseCacheStoreOptions.maxEntries} cap for its
 * no-preference variant. Each such base key holds at most one entry per
 * partition (a small bounded set), and the
 * `tools/list`-derived index depends on its entry surviving regardless of the
 * `resources/read` working-set size. Explicit language variants and
 * `resources/read` keys count toward the cap and are eligible for FIFO eviction.
 */
const CAP_EXEMPT_METHODS: ReadonlySet<string> = new Set([
    'tools/list',
    'prompts/list',
    'resources/list',
    'resources/templates/list',
    'server/discover'
]);

/**
 * In-memory default. Bounded by an insertion-ordered size cap (default `512`;
 * see {@linkcode InMemoryResponseCacheStoreOptions.maxEntries}) on the
 * `resources/read` keyspace so an unbounded stream of distinct URIs cannot
 * grow it without limit; the list-singleton methods are exempt and never
 * evicted by the cap. `Map` preserves insertion order, so the oldest live
 * capped key is the first matching iteration entry.
 */
export class InMemoryResponseCacheStore implements ResponseCacheStore {
    private readonly _entries = new Map<string, CacheEntry>();
    private readonly _cappedKeys = new Set<string>();
    private readonly _maxEntries: number;
    private _stamp = 0;
    /** Count of held entries that are subject to the cap (i.e. not in {@linkcode CAP_EXEMPT_METHODS}). */
    private _cappedSize = 0;

    constructor(options?: InMemoryResponseCacheStoreOptions) {
        this._maxEntries = options?.maxEntries ?? 512;
    }

    /** Number of held entries (for diagnostics / bounding tests). */
    get size(): number {
        return this._entries.size;
    }

    get(key: CacheKey): CacheEntry | undefined {
        return this._entries.get(keyOf(key));
    }

    set(key: CacheKey, entry: { value: string; expiresAt?: number; scope?: CacheScope }): number {
        const k = keyOf(key);
        const exempt = CAP_EXEMPT_METHODS.has(key.method) && key.variant === undefined;
        const isNew = !this._entries.has(k);
        // Evict the oldest CAPPED entry first when adding a NEW capped key
        // would exceed the cap (re-set of an existing key never evicts; an
        // exempt-method write never evicts). `Map` iteration order is
        // insertion order, so the first non-exempt key is the oldest one.
        if (!exempt && isNew && this._maxEntries > 0 && this._cappedSize >= this._maxEntries) {
            for (const oldKey of this._entries.keys()) {
                if (this._cappedKeys.has(oldKey)) {
                    this._entries.delete(oldKey);
                    this._cappedKeys.delete(oldKey);
                    this._cappedSize--;
                    break;
                }
            }
        }
        const stamp = ++this._stamp;
        this._entries.set(k, { ...entry, stamp });
        if (isNew && !exempt) {
            this._cappedKeys.add(k);
            this._cappedSize++;
        }
        return stamp;
    }

    delete(key: CacheKey): void {
        const k = keyOf(key);
        if (this._entries.delete(k) && this._cappedKeys.delete(k)) this._cappedSize--;
    }

    deleteVariants(key: Omit<CacheKey, 'variant'>): void {
        const prefix = variantPrefix(key);
        for (const k of this._entries.keys()) {
            if (!k.startsWith(prefix)) continue;
            this._entries.delete(k);
            if (this._cappedKeys.delete(k)) this._cappedSize--;
        }
    }

    evict(method: string): void {
        const prefix = `${method}\0`;
        for (const k of this._entries.keys()) {
            if (k.startsWith(prefix)) {
                this._entries.delete(k);
                if (this._cappedKeys.delete(k)) this._cappedSize--;
            }
        }
    }

    clear(): void {
        this._entries.clear();
        this._cappedKeys.clear();
        this._cappedSize = 0;
    }
}

/**
 * Serialize a {@linkcode CacheKey} for the in-memory map. `method` is always
 * an SDK-set MCP method string (never contains a NUL), so the `\0` prefix
 * delimiter is safe and lets {@linkcode InMemoryResponseCacheStore.evict} do a
 * cheap prefix scan. `partition` (already a JSON-encoded
 * `[serverIdentity, principal]` pair) and `params` (a resource URI on the
 * `resources/read` path — caller-controlled) are JSON-array-encoded together,
 * which is collision-free regardless of any NUL or delimiter characters they
 * carry.
 */
function keyOf(key: CacheKey): string {
    return `${key.method}\0${JSON.stringify([key.partition ?? '', key.params ?? '', key.variant ?? null])}`;
}

function variantPrefix(key: Omit<CacheKey, 'variant'>): string {
    const encoded = JSON.stringify([key.partition ?? '', key.params ?? '']);
    return `${key.method}\0${encoded.slice(0, -1)},`;
}

/**
 * Serialize a `{method, params}` pair for the eviction-generation map. The
 * list singletons key on `method` alone (their {@linkcode ClientResponseCache.evict}
 * is whole-method); `resources/read` keys on `` `${method}\0${uri}` `` so
 * {@linkcode ClientResponseCache.evictKey} bumps a per-URI counter.
 */
function genKey(method: string, params?: string): string {
    return params === undefined || params === '' ? method : `${method}\0${params}`;
}

function fetchedKey(method: string, params: string | undefined, variant: string | undefined): string {
    return `${genKey(method, params)}\0${JSON.stringify(variant ?? null)}`;
}

/**
 * Upper bound on the server-supplied `ttlMs` honoured by
 * {@linkcode ClientResponseCache} (24h). A server cannot pin an entry
 * indefinitely.
 */
export const MAX_CACHE_TTL_MS = 86_400_000;

/**
 * The `Client`'s cache-coordination collaborator.
 *
 * Owns the per-connection cache state that used to live as five private
 * fields on `Client` — the backing {@linkcode ResponseCacheStore}, the
 * per-method eviction-generation counter, the user-supplied/default flag, and
 * the stamp-memoized derived indices over the `tools/list` entry. `Client`
 * holds exactly one instance and never reaches past it to the store.
 *
 * Not exported from the package index — internal to the client package.
 *
 * @internal
 */
export class ClientResponseCache {
    /**
     * Per-logical-key eviction-generation counter. {@linkcode evict} (whole
     * method) and {@linkcode evictKey} (single `{method, params}`) bump it
     * before touching the store; {@linkcode captureGeneration} reads it before
     * the request; {@linkcode write} skips when it moved — so a `list_changed`
     * arriving mid-walk, or a `resources/updated` arriving while a
     * `readResource()` for the same URI is in flight, is not overwritten by
     * the in-flight request's stale write. The map key is `method` for the
     * list singletons and `` `${method}\0${params}` `` for per-URI keys.
     *
     * Growth is bounded by keys the CLIENT has issued a `captureGeneration`
     * for: {@linkcode captureGeneration} records the key (so an interleaved
     * {@linkcode evictKey} sees there is an in-flight write to suppress);
     * {@linkcode evictKey} only bumps a key that is already recorded — a
     * server streaming `notifications/resources/updated` for URIs the client
     * has never read therefore cannot grow this map.
     */
    private readonly _evictionGeneration = new Map<string, number>();
    /** Exact language variants observed for each logical `{method, params}` key. */
    private readonly _variants = new Map<string, Set<string | undefined>>();
    /**
     * `name → Tool` index derived from the cached `tools/list` entry, memoized
     * against the entry's `stamp` so it re-derives only when the backing entry
     * changes (mcp.d's `cachedTool` pattern).
     */
    private _toolIndex?: { stamp: number; value: string; byName: Map<string, Tool> };
    /**
     * `name → compiled output-schema validator` derived from the cached
     * `tools/list` entry; same stamp-keyed memoization as `_toolIndex`. Typed
     * `unknown` so this class stays free of any validator-provider dependency
     * — the compile callback supplied to {@linkcode outputValidator} owns the
     * concrete type.
     */
    private _toolOutputValidatorIndex?: { stamp: number; value: string; byName: Map<string, unknown> };
    /**
     * The connected server's identity (`serverInfo.name@version`, the
     * transport's `sessionId`, or a client-generated per-connection
     * surrogate). Set by the `Client` immediately after a successful connect;
     * `''` is the pre-connect sentinel. Every storage partition is derived
     * from this (see `_partitionFor`), so two clients sharing one store but
     * connected to different servers never collide on `tools/list` and a
     * server cannot read another server's `'public'` entries.
     */
    private _serverIdentity = '';
    // The token epoch in which this client started fetching each entry it wrote.
    private readonly _fetchedIn = new Map<string, { stamp: number; epoch: AuthEpoch }>();
    private readonly _localStores = new Map<string, ResponseCacheStore>();

    constructor(
        private readonly _store: ResponseCacheStore,
        /**
         * Whether `_store` was supplied by the caller. A user-supplied store is
         * never `clear()`ed by {@linkcode resetForReconnect} (defeats the only
         * reason to supply one).
         */
        private readonly _isUserSupplied: boolean,
        /**
         * Sink for a custom store's `set()`/`evict()` failure. {@linkcode write}
         * never lets a store rejection cost the caller a result it already
         * fetched — the failure is reported here and the write resolves. The
         * `Client` wires this to `onerror`.
         */
        private readonly _reportError: (error: unknown) => void = () => {},
        /**
         * The opaque per-principal identifier for this client (the
         * `private`-scope storage slot within the connected server's
         * namespace). `''` (the default) makes the `private` slot identical to
         * the server's shared `public` slot — the safe single-tenant posture.
         * See `_partitionFor`.
         */
        private readonly _cachePartition: string = '',
        /**
         * Clock seam (testing). The freshness check (`entry.expiresAt > now()`)
         * and the `expiresAt = now() + ttlMs` stamp both read it via
         * {@linkcode now}. Default `Date.now`.
         */
        private readonly _now: () => number = Date.now
    ) {}

    /** The clock used for every freshness computation and check. */
    now(): number {
        return this._now();
    }

    // Results that pass through middleware belong to this client, so they get a store no other client sees.
    keepLocal(method: string): void {
        if (this._localStores.has(method)) return;
        this._localStores.set(method, new InMemoryResponseCacheStore());
    }

    // Falls back to the server's own list; stamps are per store, so the indexes compare the value too.
    private async _probeTools(variant?: string): Promise<CacheEntry | undefined> {
        const entry = await this._probe('tools/list', undefined, variant);
        return entry ?? (this._localStores.has('tools/list') ? this._probe('tools/list', undefined, variant, this._store) : undefined);
    }

    localFollowsToken(method: string): boolean {
        return this._cachePartition === '' && this._localStores.has(method);
    }

    private _storeFor(method: string): ResponseCacheStore {
        return this._localStores.get(method) ?? this._store;
    }

    /**
     * Record the connected server's identity. Called by `Client` immediately
     * after a successful connect: `serverInfo.name@version` when the server
     * identified itself, else the transport's `sessionId`, else a
     * client-generated per-connection surrogate (`serverInfo` is a spec
     * SHOULD on 2026-07-28, so anonymous servers exist). Surrogate-keyed
     * partitions are NOT stable across reconnects — no identity means no
     * cross-connection cache reuse, and a shared long-lived store should
     * bound its own size accordingly. Every partition derived after this
     * call is scoped to this identity; entries written under the pre-connect
     * `''` sentinel are no longer reachable.
     */
    setServerIdentity(identity: string): void {
        this._serverIdentity = identity;
    }

    /**
     * Derive the storage partition for `scope`. The encoding is
     * `JSON.stringify([serverIdentity, principal])` — JSON escaping makes it
     * collision-free by construction: a malicious server cannot craft a
     * `serverInfo.name`/`version` whose concatenated form bleeds into another
     * server's namespace or another principal's slot, regardless of `@` / `|`
     * / `"` / NUL in the server-controlled strings. `'public'` →
     * `[serverIdentity, '']` (shared within this server); `'private'` →
     * `[serverIdentity, cachePartition]`. When `cachePartition` is `''` the
     * two coincide.
     */
    private _partitionFor(scope: CacheScope): string {
        return JSON.stringify([this._serverIdentity, scope === 'public' ? '' : this._cachePartition]);
    }

    /**
     * Two-probe lookup: this client's own (private) partition first, then the
     * connected server's shared (public) partition. The shared probe is gated
     * on `entry.scope === 'public'` — a co-tenant client that omits
     * `cachePartition` writes its `'private'`-scoped entries at the public
     * partition, and serving those to a correctly-partitioned client would
     * leak private bodies (mcp.d's `cachedEntry` two-probe order; the scope
     * gate is defence-in-depth on top of the partition split). When
     * `cachePartition` is `''` the two partitions are identical and only one
     * probe is issued.
     */
    private _rememberVariant(method: string, params: string | undefined, variant: string | undefined): string | undefined {
        const key = genKey(method, params);
        const variants = this._variants.get(key) ?? new Set<string | undefined>();
        variants.add(variant);
        this._variants.set(key, variants);
        return variant;
    }

    private async _probe(
        method: string,
        params?: string,
        variant?: string,
        store = this._storeFor(method)
    ): Promise<CacheEntry | undefined> {
        const key = { method, params: params ?? '', variant: this._rememberVariant(method, params, variant) };
        const ownPartition = this._partitionFor('private');
        const own = await store.get({ ...key, partition: ownPartition });
        if (own !== undefined) return own;
        const sharedPartition = this._partitionFor('public');
        if (sharedPartition === ownPartition) return undefined;
        const shared = await store.get({ ...key, partition: sharedPartition });
        return shared?.scope === 'public' ? shared : undefined;
    }

    /**
     * Bump the per-method generation (so an in-flight {@linkcode write} for the
     * same method becomes a no-op) and drop the connected server's two list
     * singletons (own + shared partition; `params: ''`). The generation bump
     * is unconditional and FIRST — the {@linkcode write} race guard relies on
     * the bump, not on the store's deletes completing.
     *
     * Eviction is scoped to this client's `[serverIdentity, principal]`
     * partitions (mirroring {@linkcode evictKey}) — the method-wide
     * `store.evict()` is NOT called, so on a shared store one server's
     * `list_changed` cannot wipe a co-tenant's entry. A custom store's
     * `delete()` may throw or reject; each partition is guarded
     * independently so a failure on one does not skip the other, the failure
     * is reported via the constructor's sink, and the call resolves so
     * dispatch proceeds.
     */
    async evict(method: string): Promise<void> {
        this._evictionGeneration.set(method, (this._evictionGeneration.get(method) ?? 0) + 1);
        await this._deleteAllVariants(method, '');
    }

    /**
     * Guarded two-partition delete of `{method, params}`: each partition's
     * `delete` is independently wrapped so a custom store's failure on one is
     * reported and does not skip the other, and the call always resolves.
     */
    private async _deleteBoth(method: string, params: string, variant?: string): Promise<void> {
        const ownPartition = this._partitionFor('private');
        const sharedPartition = this._partitionFor('public');
        for (const partition of [ownPartition, sharedPartition])
            void this._localStores.get(method)?.delete({ method, params, variant, partition });
        try {
            await this._store.delete({ method, params, variant, partition: ownPartition });
        } catch (error) {
            this._reportError(error);
        }
        if (sharedPartition !== ownPartition) {
            try {
                await this._store.delete({ method, params, variant, partition: sharedPartition });
            } catch (error) {
                this._reportError(error);
            }
        }
    }

    private async _deleteAllVariants(method: string, params: string): Promise<void> {
        const key = genKey(method, params);
        const variants = this._variants.get(key) ?? new Set<string | undefined>([undefined]);
        for (const variant of variants) {
            await this._deleteBoth(method, params, variant);
        }
        const localStore = this._localStores.get(method);
        for (const partition of new Set([this._partitionFor('private'), this._partitionFor('public')])) {
            void localStore?.deleteVariants?.({ method, params, partition });
        }
        if (this._store.deleteVariants !== undefined) {
            const ownPartition = this._partitionFor('private');
            const sharedPartition = this._partitionFor('public');
            try {
                await this._store.deleteVariants({ method, params, partition: ownPartition });
            } catch (error) {
                this._reportError(error);
            }
            if (sharedPartition !== ownPartition) {
                try {
                    await this._store.deleteVariants({ method, params, partition: sharedPartition });
                } catch (error) {
                    this._reportError(error);
                }
            }
            this._variants.delete(key);
            return;
        }
        this._variants.delete(key);
    }

    /**
     * Drop the single logical entry `{method, params}` from BOTH the private
     * and public partitions for this client's connected server (mcp.d's
     * `invalidateLogical`). Used for `notifications/resources/updated`'s
     * per-URI eviction. The per-key generation is bumped FIRST (so an
     * in-flight {@linkcode write} for the same `{method, params}` becomes a
     * no-op and cannot re-cache the now-stale body) but only when the key was
     * already recorded by {@linkcode captureGeneration} — bounding the map to
     * keys the client has actually read. A custom store's `delete()` may
     * throw or reject; each partition's delete is guarded independently so a
     * failure on one does not skip the other, and the call resolves so
     * dispatch proceeds.
     */
    async evictKey(method: string, params: string): Promise<void> {
        const gk = genKey(method, params);
        // Only bump a key the client has actually captured: if no entry is
        // present there is no in-flight write to suppress, and an
        // unconditional bump would let a server streaming distinct-URI
        // `resources/updated` notifications grow this map without bound. The
        // store deletes still run regardless (a previously-written entry may
        // be held even when the generation entry has since been cleared by
        // `resetForReconnect`).
        const current = this._evictionGeneration.get(gk);
        if (current !== undefined) this._evictionGeneration.set(gk, current + 1);
        await this._deleteAllVariants(method, params);
    }

    /**
     * Snapshot the eviction generation for `{method, params}` before issuing
     * the request (a list walk's page 1, or a `resources/read` for `params`).
     * Records the key so an interleaved {@linkcode evictKey} for the same
     * `{method, params}` knows there is an in-flight write to suppress and
     * bumps; without the record, `evictKey`'s recorded-only bump would skip
     * and the stale body would be cached.
     */
    captureGeneration(method: string, params?: string, variant?: string): number {
        this._rememberVariant(method, params, variant);
        const gk = genKey(method, params);
        const current = this._evictionGeneration.get(gk) ?? 0;
        this._evictionGeneration.set(gk, current);
        return current;
    }

    /**
     * Write `value` under `{method}` unless the per-method generation moved
     * since `capturedGen` was taken — a `list_changed` that landed mid-walk has
     * already invalidated the result the caller is about to write, and
     * overwriting the eviction with the stale aggregate would lose the
     * invalidation.
     *
     * The value is stored as its JSON-serialized document; serialization
     * doubles as the mutation barrier, so a caller mutating the returned
     * aggregate cannot reach the cache or its derived indices. A value that
     * is not JSON-serializable (reachable only via in-process transports)
     * fails the write loudly into the `reportError` sink. A custom store
     * whose `set()` throws or rejects is routed to the same sink and the
     * write resolves — cache bookkeeping never costs the caller a result it
     * already fetched.
     *
     * `freshness` carries the client-computed `expiresAt` (absolute ms epoch,
     * `now + ttlMs`) and the server-reported `cacheScope`. The storage
     * `partition` is derived from the scope via `_partitionFor`:
     * `'public'` → `[serverIdentity, '']` (shared within this server);
     * `'private'` → `[serverIdentity, cachePartition]` (so a shared store
     * never serves a private entry to another identity). Absent `freshness`
     * preserves the substrate write (no `expiresAt`, private partition) — the
     * `tools/list` retain-for-schema posture: never served by
     * {@linkcode read}'s freshness gate, always readable by
     * {@linkcode toolDefinition}.
     *
     * After storing under the derived partition, the same `{method, params}`
     * is deleted from the OPPOSITE partition (mirroring {@linkcode evictKey}'s
     * two-partition posture). A server that flips a result's `cacheScope` for
     * the same key would otherwise leave the previous entry in the other slot
     * — and since `_probe` checks own-partition first, a stale private entry
     * would shadow the fresh public one (or a stale public entry would keep
     * serving co-tenants). Both store calls are independently guarded so a
     * custom store's failure on one does not skip the other.
     */
    async write(
        method: string,
        value: unknown,
        capturedGen: number,
        freshness?: { expiresAt: number; scope: CacheScope; params?: string; variant?: string },
        epoch?: AuthEpoch
    ): Promise<void> {
        if ((this._evictionGeneration.get(genKey(method, freshness?.params)) ?? 0) !== capturedGen) return;
        const params = freshness?.params ?? '';
        const variant = this._rememberVariant(method, freshness?.params, freshness?.variant);
        const ownPartition = this._partitionFor('private');
        const sharedPartition = this._partitionFor('public');
        const partition = (freshness?.scope ?? 'private') === 'public' ? sharedPartition : ownPartition;
        try {
            const stamp = await this._storeFor(method).set(
                { method, params, variant, partition },
                { value: encodeCacheValue(value), expiresAt: freshness?.expiresAt, scope: freshness?.scope }
            );
            if (epoch !== undefined) this._fetchedIn.set(fetchedKey(method, params, variant), { stamp, epoch });
        } catch (error) {
            this._reportError(error);
        }
        if (sharedPartition !== ownPartition) {
            try {
                await this._storeFor(method).delete({
                    method,
                    params,
                    variant,
                    partition: partition === ownPartition ? sharedPartition : ownPartition
                });
            } catch (error) {
                this._reportError(error);
            }
        }
    }

    /**
     * Serve the fresh cached result for `{method, params}`, or `undefined`.
     * Lookup is the two-probe order (own-partition then this server's shared
     * partition, gated on `scope === 'public'`); freshness is
     * `entry.expiresAt > now()` (a missing `expiresAt` is never fresh),
     * checked BEFORE decoding so stale entries cost no parse. Every hit is
     * freshly parsed, so the caller owns the value outright. An entry whose
     * document does not parse or is not an object (corrupted external
     * store) is reported,
     * deleted, and treated as a miss — deleted because a fresh-but-corrupt
     * entry would otherwise re-parse and re-report on every read until its
     * `expiresAt` passes.
     */
    async read(
        method: string,
        params?: string,
        variant?: string,
        currentEpoch?: () => Promise<AuthEpoch | undefined>
    ): Promise<{ value: unknown } | undefined> {
        const entry = await this._probe(method, params, variant);
        if (entry?.expiresAt === undefined || !(entry.expiresAt > this.now())) return undefined;
        // Without a `cachePartition`, entries follow the access token; middleware may have personalised a public one.
        if ((entry.scope !== 'public' || this._localStores.has(method)) && this._cachePartition === '' && currentEpoch !== undefined) {
            const fetched = this._fetchedIn.get(fetchedKey(method, params, variant));
            const current = await currentEpoch();
            // An entry from another client or connection is served only until the token first changes.
            const sameToken = fetched?.stamp === entry.stamp ? fetched?.epoch === current : current?.first;
            if (!sameToken) return undefined;
        }
        try {
            const parsed: unknown = JSON.parse(entry.value);
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                throw new TypeError('cached document is not an object');
            }
            return { value: parsed };
        } catch (error) {
            this._reportError(error);
            await this._deleteBoth(method, params ?? '', variant);
            return undefined;
        }
    }

    /**
     * Connection reset. The per-instance default store IS cleared
     * (connection-scoped); a user-supplied store is NOT — that would defeat
     * the only reason to supply one. Unwrapped methods' generations and every
     * derived index are dropped regardless: they are connection-scoped even when the
     * backing store survives, so the next read re-derives from whatever the
     * store still holds. The server identity returns to the pre-connect
     * sentinel. The default impl is synchronous, so the `MaybePromise<void>`
     * return is a plain void here and the caller need not await.
     */
    resetForReconnect(): void {
        if (!this._isUserSupplied) void this._store.clear();
        for (const store of this._localStores.values()) void store.clear();
        for (const [key, generation] of this._evictionGeneration) {
            // Middleware can hold a result past its connection; the bump drops that late write.
            if (this._localStores.has(key.split('\0')[0]!)) this._evictionGeneration.set(key, generation + 1);
            else this._evictionGeneration.delete(key);
        }
        this._fetchedIn.clear();
        this._variants.clear();
        this._toolIndex = undefined;
        this._toolOutputValidatorIndex = undefined;
        this._serverIdentity = '';
    }

    /**
     * The descriptor for tool `name` taken from the cached `tools/list` entry.
     * The `name → Tool` index is memoized against the entry's `stamp` and
     * re-derived only when the backing entry changes (mcp.d's `cachedTool`).
     * Returns `undefined` only when no `tools/list` response is held at all,
     * or the held list does not contain `name`.
     *
     * Consumed by `callTool()`'s SEP-2243 `_resolveXMcpHeaderScan` (mirroring)
     * and, via {@linkcode outputValidator}, its output-schema validation.
     */
    async toolDefinition(name: string, variant?: string): Promise<Tool | undefined> {
        const entry = await this._probeTools(variant);
        if (entry === undefined) {
            this._toolIndex = undefined;
            return undefined;
        }
        if (this._toolIndex?.stamp !== entry.stamp || this._toolIndex.value !== entry.value) {
            const list = this._decodeListTools(entry);
            const byName = new Map<string, Tool>();
            if (list !== undefined) for (const tool of list.tools) byName.set(tool.name, tool);
            // A failed decode memoizes an EMPTY index under the same stamp, so
            // the corrupt document is parsed (and reported) once per stamp —
            // not once per callTool — and a later rewrite re-derives.
            this._toolIndex = { stamp: entry.stamp, value: entry.value, byName };
        }
        return this._toolIndex.byName.get(name);
    }

    /**
     * The compiled output-schema validator for tool `name`, derived from the
     * cached `tools/list` entry — same source and same stamp-keyed
     * memoization as {@linkcode toolDefinition}. The `name → validator` index
     * re-derives only when the backing entry's stamp changes (a refetched
     * `tools/list` recompiles; a `list_changed` eviction drops it). Returns
     * `undefined` when no `tools/list` is held, the tool is absent, or it has
     * no `outputSchema`.
     *
     * `compile` is the caller-supplied validator-compile callback (the
     * `Client` passes its `_jsonSchemaValidator` wrapper) so this
     * class carries no validator-provider dependency. One tool's uncompilable
     * `outputSchema` (e.g. an invalid `pattern` regex or unresolvable `$ref`)
     * must not poison every other tool's `callTool` — the callback isolates
     * that compile error per tool by returning a per-tool error variant which
     * the index stores alongside the good ones, and `callTool` surfaces it as
     * a typed `InvalidParams` only for that name. Because the error is held on
     * this stamp-keyed substrate (not a parallel map), it inherits the
     * substrate's invalidation lifecycle: a `list_changed` eviction drops it,
     * a refetched `tools/list` re-derives it, and `resetForReconnect` clears
     * the lot.
     */
    async outputValidator<V>(name: string, compile: (tool: Tool) => V | undefined, variant?: string): Promise<V | undefined> {
        const entry = await this._probeTools(variant);
        if (entry === undefined) {
            this._toolOutputValidatorIndex = undefined;
            return undefined;
        }
        if (this._toolOutputValidatorIndex?.stamp !== entry.stamp || this._toolOutputValidatorIndex.value !== entry.value) {
            const list = this._decodeListTools(entry) ?? { tools: [] };
            const byName = new Map<string, unknown>();
            for (const tool of list.tools) {
                const compiled = compile(tool);
                if (compiled !== undefined) byName.set(tool.name, compiled);
            }
            this._toolOutputValidatorIndex = { stamp: entry.stamp, value: entry.value, byName };
        }
        return this._toolOutputValidatorIndex.byName.get(name) as V | undefined;
    }

    /** Parse a held `tools/list` document for the index builders; a document
     * that does not parse OR whose `tools` is not an array of objects
     * (both mean a corrupted external store) is reported and treated as if
     * nothing were held. Callers memoize the outcome against the entry's
     * stamp, so a corrupt document costs one parse + report per stamp, not
     * per lookup. */
    private _decodeListTools(entry: CacheEntry): ListToolsResult | undefined {
        try {
            const parsed = JSON.parse(entry.value) as ListToolsResult | null;
            if (!Array.isArray(parsed?.tools) || !parsed.tools.every(t => t !== null && typeof t === 'object')) {
                throw new TypeError('cached tools/list document has a malformed tools array');
            }
            return parsed;
        } catch (error) {
            this._reportError(error);
            return undefined;
        }
    }
}

/**
 * Serialize a result for storage; throws TypeError for anything without a
 * JSON representation (legal wire results always have one). Two failure
 * modes need folding into that one throw: `JSON.stringify` throws on cycles
 * and BigInt, but silently returns `undefined` (not a string) for a
 * top-level function, symbol, or `undefined`.
 */
function encodeCacheValue(value: unknown): string {
    let json: string | undefined;
    try {
        json = JSON.stringify(value);
    } catch (error) {
        throw new TypeError(`cache value is not JSON-serializable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (typeof json !== 'string') throw new TypeError('cache value is not JSON-serializable: it has no JSON representation');
    return json;
}
