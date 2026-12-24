// Synthetic schemas for uses other than MCP tools.
import type { Case } from './types';

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false
});

const order = object(
    {
        id: { type: 'string', format: 'uuid' },
        email: { type: 'string', format: 'email' },
        currency: { enum: ['EUR', 'GBP', 'USD'] },
        note: { type: 'string', maxLength: 500 },
        address: object({
            street: { type: 'string', minLength: 1 },
            city: { type: 'string' },
            country: { type: 'string', pattern: '^[A-Z]{2}$' }
        }),
        lines: {
            type: 'array',
            minItems: 1,
            items: object({ sku: { type: 'string' }, quantity: { type: 'integer', minimum: 1 }, price: { type: 'number', minimum: 0 } })
        }
    },
    ['id', 'email', 'currency', 'address', 'lines']
);
const anOrder = (n: number, quantity: number) => ({
    id: `123e4567-e89b-42d3-a456-42661417400${n}`,
    email: `customer${n}@example.com`,
    currency: n % 2 ? 'EUR' : 'USD',
    ...(n % 3 === 0 && { note: 'Leave it with a neighbour' }),
    address: { street: `${n} High Street`, city: 'London', country: 'GB' },
    lines: Array.from({ length: 1 + (n % 4) }, (_, i) => ({ sku: `sku-${i}`, quantity: i ? i : quantity, price: 9.99 }))
});
const orders = (quantity: number) => Array.from({ length: 8 }, (_, n) => anOrder(n, quantity));

const row = object({
    id: { type: 'integer', minimum: 0 },
    name: { type: 'string', minLength: 1 },
    score: { type: 'number' },
    active: { type: 'boolean' },
    tags: { type: 'array', items: { type: 'string' } }
});
const rows = (lastId: number) =>
    Array.from({ length: 12_000 }, (_, i) => ({
        id: i < 11_999 ? i : lastId,
        name: `Row number ${i}`,
        score: i / 4,
        active: i % 2 === 0,
        tags: ['alpha', 'beta']
    }));

const tree = object(
    { name: { type: 'string' }, size: { type: 'integer', minimum: 0 }, children: { type: 'array', items: { $ref: '#' } } },
    ['name', 'size']
);
const aTree = (depth: number, lastSize: number): unknown =>
    depth ? { name: 'folder', size: 0, children: [1, 1, lastSize].map(size => aTree(depth - 1, size)) } : { name: 'file', size: lastSize };

export const useCases: Case[] = [
    { name: 'body', schema: order, valid: orders(1), invalid: orders(0) },
    { name: 'array', schema: { type: 'array', items: row }, valid: [rows(0)], invalid: [rows(-1)] },
    { name: 'tree', schema: { $id: 'https://example.com/tree', ...tree }, valid: [aTree(5, 1)], invalid: [aTree(5, -1)] }
];
