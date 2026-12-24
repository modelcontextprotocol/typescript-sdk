// The schemas that later ones can refer to. An $id belongs to the first schema that claims it, for as long as that is kept.
import type { SchemaDocument } from '../engine/document';
import { Names } from '../engine/names';

// The first schemas are kept for good, and the latest for a while. Each group has these limits.
const MAX_COUNT = 256;
const MAX_WEIGHT = 500_000;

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
