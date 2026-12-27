// Copy of core's lists.ts: the wire layer shares no runtime schema code with the public layer.
import * as z from 'zod/v4';

const MAX_ISSUES = 10;

// Skips the remaining items once a list has MAX_ISSUES issues; item schemas must be synchronous.
export function limitIssues<T extends z.ZodArray | z.ZodRecord>(schema: T): T {
    let count = 0;
    let limited: z.core.$ZodType | undefined;

    function build(): z.core.$ZodType {
        const def = schema._zod.def;
        const item = def.type === 'array' ? def.element : def.valueType;
        const counted = z.clone(item);
        counted._zod.run = (payload, ctx) => {
            if (count >= MAX_ISSUES) return payload;
            const result = item._zod.run(payload, ctx) as z.core.ParsePayload;
            count += result.issues.length;
            return result;
        };
        return z.clone(schema, { ...def, [def.type === 'array' ? 'element' : 'valueType']: counted });
    }

    schema._zod.run = (payload, ctx) => {
        const outer = count;
        count = 0;
        try {
            const result = (limited ??= build())._zod.run(payload, ctx) as z.core.ParsePayload;
            if (count >= MAX_ISSUES) {
                // A list with skipped items must fail, and later refinements must not see it.
                if (result.issues.length === 0) result.issues.push({ code: 'custom', input: payload.value });
                for (const issue of result.issues) Object.assign(issue, { continue: false });
            }
            return result;
        } finally {
            count = outer;
        }
    };
    return schema;
}

export function arrayOf<T extends z.ZodType>(item: T): z.ZodArray<T> {
    return limitIssues(z.array(item));
}

export function recordOf<T extends z.ZodType>(value: T): z.ZodRecord<z.ZodString, T> {
    return limitIssues(z.record(z.string(), value));
}
