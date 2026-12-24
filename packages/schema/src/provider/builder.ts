// Compiling for the SDK: fixed options, the package's own matcher, and a meter that sees everything that is built.
import draft07 from '../ajv/meta/draft07.json';
import draft2019 from '../ajv/meta/draft2019.json';
import draft2020 from '../ajv/meta/draft2020.json';
import type { Scope, Syntax } from '../engine/build';
import { Builder, RARE, SLOT_UNITS } from '../engine/build';
import { SchemaDocument } from '../engine/document';
import { ANY, NUMBER, STRING } from '../engine/kinds';
import { charge, keep, MAX_HASHED, startsWithDigit } from '../engine/meter';
import { Names } from '../engine/names';
import { matcherFor } from '../engine/pattern';
import type { Pattern, Rule } from '../engine/rule';
import { LIMITS } from '../engine/rule';
import type { Draft, Loose, SchemaObject } from '../engine/types';
import type { Visit } from '../engine/walk';
import { FORMAT_LIMITS, limitTest } from '../formatLimits';
import { fullFormats } from '../formats';
import { clip } from './message';

type Find = (uri: string) => SchemaDocument | undefined;
// Sees the target of a reference before anything is done with it.
type OnTarget = (schema: unknown) => void;

// Keeps a long chain of references off the stack.
const MAX_NESTED_TARGETS = 40;
const MAX_WARNINGS = 32;

const FORMAT_LIMIT: Syntax = { flags: STRING | LIMITS | RARE, accepts: STRING };

// For a tool that takes a schema as an argument.
const metaSchemas: Partial<Record<Draft, SchemaDocument[]>> = {};
const warned = new Set<string>();

function draftOf({ $schema }: SchemaObject): Draft {
    // The usual spellings come first, since the first use of a regular expression is slow.
    if (typeof $schema !== 'string' || $schema === 'https://json-schema.org/draft/2020-12/schema') return 2020;
    if ($schema === 'http://json-schema.org/draft-07/schema#') return 7;
    const match = /^https?:\/\/json-schema\.org\/draft(?:\/(2020-12|2019-09)|-0[67])\/schema#?$/.exec($schema);
    if (match) return Number.parseInt(match[1] ?? '7') as Draft;
    throw new Error(
        `JSON Schema declares an unsupported dialect ("$schema": "${$schema.slice(0, 200)}"). ` +
            'This validator supports JSON Schema 2020-12, 2019-09, draft-07, and draft-06.'
    );
}

function unknownFormat(name: string): void {
    const text = JSON.stringify(clip(name, 100));
    if (warned.size === MAX_WARNINGS || warned.has(text)) return;
    warned.add(text);
    console.warn(`unknown format ${text} ignored in schema`);
}

class PeerBuilder extends Builder {
    // The targets that wait because too many are being built inside one another.
    readonly postponed: (() => void)[] = [];
    private depth = 0;
    private patterns: Map<string, Pattern> | undefined;

    constructor(
        document: SchemaDocument,
        private readonly find: Find,
        private readonly onTarget?: OnTarget
    ) {
        super(document, draftOf(document.schema as SchemaObject), ANY);
    }

    lookup(uri: string): SchemaDocument | undefined {
        const { draft } = this;
        const known = (metaSchemas[draft] ??= (draft === 7 ? draft07 : draft === 2019 ? draft2019 : draft2020).map(
            schema => new SchemaDocument(schema)
        ));
        return known.find(document => uri === document.uri || uri === 'http://json-schema.org/schema') ?? this.find(uri);
    }

    regExp(pattern: string): Pattern {
        keep(SLOT_UNITS);
        if (pattern.length >= MAX_HASHED) return matcherFor(pattern);
        charge(pattern.length >> 7);
        const made = (this.patterns ??= new Names());
        if (!made.has(pattern)) made.set(pattern, matcherFor(pattern));
        return made.get(pattern)!;
    }

    protected custom(name: string): Syntax | undefined {
        // Integers are slow to list, and an array in place of a schema has one for each item.
        if (startsWithDigit(name)) charge(2 * SLOT_UNITS);
        return Object.hasOwn(FORMAT_LIMITS, name) ? FORMAT_LIMIT : undefined;
    }

    protected limit(extra: Loose): void {
        const name = extra.format;
        const format = Object.hasOwn(fullFormats, name) && (fullFormats as Loose)[name];
        if (format && format !== true) extra.formatTest = { kinds: format.type ? NUMBER : STRING, test: format.validate ?? format };
        if (!format && name !== undefined) unknownFormat(name);
        for (const keyword in FORMAT_LIMITS) {
            if (extra[keyword] === undefined) continue;
            if (name === undefined) throw new Error(`parent schema must have dependencies of ${keyword}: format`);
            keep(4 * SLOT_UNITS);
            (extra.formatLimits ??= []).push(formatLimit(keyword, name, format, extra[keyword]));
        }
    }

    protected target(schema: Loose, scope: Scope): Rule {
        const { targets } = scope;
        // Any other scalar means the same as true, and numbers can be chosen to collide in a Map.
        if (typeof schema !== 'object') schema = schema !== false;
        if (!targets.has(schema)) {
            this.onTarget?.(schema);
            const rule = this.reserve(schema, '#');
            const fill = () => targets.set(schema, this.rule(schema, null, '#', '', scope, rule));
            targets.set(schema, rule);
            if (this.depth++ < MAX_NESTED_TARGETS) fill();
            else this.postponed.push(fill);
            this.depth--;
        }
        return targets.get(schema);
    }
}

function formatLimit(keyword: string, name: string, format: unknown, limit: string): (visit: Visit) => boolean {
    const test = limitTest(keyword, name, format, limit);
    return visit => !test(visit.value) && visit.fail(keyword, { comparison: FORMAT_LIMITS[keyword], limit });
}

export function build(document: SchemaDocument, find: Find, onTarget?: OnTarget): Rule {
    const builder = new PeerBuilder(document, find, onTarget);
    const rule = builder.rule(document.schema, null, '#', '', null);
    for (const fill of builder.postponed) fill();
    return rule;
}
