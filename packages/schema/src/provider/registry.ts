// The schemas that later ones can refer to. An $id belongs to the first schema that claims it, for as long as that is kept.
import { SchemaDocument } from '../engine/document';
import { Names } from '../engine/names';
import { FAR } from '../engine/values';

// The first schemas are kept for good, and the latest for a while. Each group has these limits.
const MAX_COUNT = 256;
const MAX_WEIGHT = 500_000;

// The same document with a root of its own. The original keeps its validator alive, and so the documents that it refers to.
export function detached({ schema }: SchemaDocument): SchemaDocument {
    // Built as a hash table, so that its keys leave no shapes or empty slots behind.
    const root = Object.create(null);
    const keys = Object.getOwnPropertyNames(schema);
    if (!Number.isNaN(Number(keys[0]))) root[FAR] = 0;
    delete root[FAR];
    for (const key of keys) Object.defineProperty(root, key, Object.getOwnPropertyDescriptor(schema, key)!);
    const document = new SchemaDocument(Object.setPrototypeOf(root, Object.getPrototypeOf(schema)));
    document.index(true);
    return document;
}

export class Registry {
    private readonly byId = new Names<string, SchemaDocument>();
    private readonly first = { count: 0, weight: 0 };
    private readonly latest: { ids: string[]; weight: number }[] = [];
    private latestWeight = 0;

    constructor(private readonly scale: number) {}

    get(id: string): SchemaDocument | undefined {
        return this.byId.get(id);
    }

    add(document: SchemaDocument, claims: string[], size: number): void {
        const maxWeight = MAX_WEIGHT * this.scale;
        const ids = claims.filter(id => !this.byId.has(id));
        const weight = claims.reduce((sum, id) => sum + id.length, size);
        if (ids.length === 0 || weight > maxWeight) return;
        for (const id of ids) this.byId.set(id, document);
        const { first, latest } = this;
        if (first.count < MAX_COUNT && first.weight + weight <= maxWeight) {
            first.count++;
            first.weight += weight;
            return;
        }
        latest.push({ ids, weight });
        this.latestWeight += weight;
        while (latest.length > MAX_COUNT || this.latestWeight > maxWeight) {
            const oldest = latest.shift()!;
            this.latestWeight -= oldest.weight;
            for (const id of oldest.ids) this.byId.delete(id);
        }
    }
}
