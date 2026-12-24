// Compiling for Ajv's classes: their options, their schemaPaths, and targets that are built once for an instance.
import type { At, Scope, Syntax } from '../engine/build';
import { Builder, EXTENDED, INDEXED } from '../engine/build';
import type { Resource, SchemaDocument } from '../engine/document';
import { locate } from '../engine/document';
import { pathOf } from '../engine/errors';
import { ANY, INFINITE, NAN, OBJECT } from '../engine/kinds';
import type { Extra, Pattern, Rule } from '../engine/rule';
import { ALWAYS, INERT, LARGE } from '../engine/rule';
import type { AnySchema, Loose, SchemaObject } from '../engine/types';
import { isMetaUri, normalizeId, withoutFragment } from '../engine/uri';
import { isContainer } from '../engine/values';
import { MissingRefError, unsupported } from './errors';
import { extend, isInert, mutates, TENTATIVE } from './extensions';
import type { Host } from './host';
import { formatTest, regExp } from './host';
import { TAKES_DATA } from './metaSchemas';
import { isLocal, markName, sizeOf } from './paths';

// What a compile found, for the later ones that reuse its targets.
type Origin = Partial<Pick<AjvBuilder, 'rules' | 'contextual' | 'effects' | 'hooked'>>;

const CUSTOM: Syntax = { flags: EXTENDED, accepts: ANY };
const MAX_SPELLINGS = 8;

const isAssertion = (name: string) =>
    TAKES_DATA.test(name) ? name !== 'format' : /^(?:type|nullable|m..Contains|dependentRequired)$/.test(name);

export class AjvBuilder extends Builder {
    // Set if validation has to know where in the data it is.
    contextual: unknown;
    // Counts the keywords that only the walker can apply, even to valid data.
    effects = 0;
    // Set if some of those do more than change the data.
    hooked: unknown;
    // The number of subschemas built so far.
    rules = 0;
    // How deep in the data the current subschema applies. Only counted with the $data option.
    level = 0;
    // The targets that were built by earlier compiles.
    borrowed: Set<Rule> | null = null;
    // What host.visit returned for the current subschema.
    private state: Loose;
    // Counts references to targets that have effects, or are still being built.
    private doubts = 0;
    // Counts the subschemas that coerce or remove what they would reject.
    private mutators = 0;
    // Empty until the compile has succeeded.
    private readonly origin: Origin = {};
    // Set if some built-in keyword may be switched off, or take its value from the data.
    private overrides: unknown;
    private readonly extendsAll: unknown;

    constructor(
        readonly host: Host,
        document: SchemaDocument
    ) {
        const { opts } = host;
        super(document, host.draft, opts.strictNumbers ? ANY & ~(INFINITE | NAN) : ANY);
        this.contextual = opts.verbose || opts.coerceTypes || opts.removeAdditional || opts.ownProperties || opts.jsPropertySyntax;
        this.hooked = opts.ownProperties;
        this.extendsAll = opts.verbose || opts.$comment || opts.useDefaults || opts.discriminator;
        this.overrides = opts.ignoreKeywordsWithRef || opts.$data || !this.asserts(document.schema);
        for (const name of host.keywords?.keys() ?? []) this.overrides ||= name === 'type' || this.table.has(name);
    }

    root(schema: AnySchema, resource?: Resource): Rule {
        const rule = this.rule(schema, null, '#', '', resource ? this.enter(null, resource) : null);
        const { rules, contextual, effects, hooked } = this;
        if (this.peers !== null) Object.assign(this.origin, { rules, contextual, effects, hooked });
        return rule;
    }

    lookup(uri: string): SchemaDocument | undefined {
        return this.host.lookup(uri);
    }

    regExp(pattern: string): Pattern {
        return regExp(this.host.opts, pattern);
    }

    protected custom(name: string): Syntax | undefined {
        return this.host.keywords?.get(name) ? CUSTOM : undefined;
    }

    protected limit(extra: Extra, rule: Rule): void {
        const { opts, formats, unknownFormat } = this.host;
        if (extra.format !== undefined && opts.validateFormats !== false) {
            const format: Loose = formats[extra.format];
            if (!format) unknownFormat(extra.format, pathOf(rule));
            else if (format.async) throw unsupported(`Format "${extra.format}" is asynchronous, which`);
            extra.formatTest = formatTest(format);
        }
        if (opts.unicode === false) extra.codeUnits = true;
        if (opts.multipleOfPrecision && extra.multipleOf !== undefined)
            extra.divides = dividesWithin(Number(`1e-${opts.multipleOfPrecision}`));
    }

    protected override extend(rule: Rule, source: SchemaObject, at: At): void {
        extend(this, rule, source, at);
    }

    override rule(source: Loose, parent: Rule | null, keyword: string, key: string, at: At, target?: Rule): Rule {
        if (!isContainer(source)) return super.rule(source, parent, keyword, key, at);
        const { host, state, level, mutators } = this;
        const { opts } = host;
        const before = this.effects + this.doubts;
        this.rules++;
        if (host.visit) {
            const via = parent ? keyword.replace('/', '') : target ? '$ref' : '';
            this.state = host.visit(source, state, via, via === keyword ? undefined : key);
        }
        if (opts.$data && parent && /(?:tems|roperties)\/?$|^contains$|^propertyNames$/.test(keyword)) this.level++;
        const schema = this.overrides ? this.inForce(source, at) : source;
        if (this.contextual && mutates(schema, opts)) this.mutators++;
        const extended = (schema !== source && (host.keywords || opts.$data)) || (this.extendsAll && !this.isEmpty(source));
        const built = super.rule(source, parent, keyword, key, at, target, schema, extended ? EXTENDED : 0);
        const rule = target ?? built;
        if (rule.parent === parent && rule.keyword !== '') {
            if (rule.flags & OBJECT || rule.logic !== null) this.finish(rule, schema);
            if (this.effects + this.doubts === before) rule.flags |= INERT;
        }
        // A subschema that is allowed to fail can change data that is valid.
        if (this.mutators !== mutators && parent && TENTATIVE.test(keyword)) this.effects++;
        this.state = state;
        this.level = level;
        return rule;
    }

    private finish(rule: Rule, schema: SchemaObject): void {
        const { ownProperties, removeAdditional } = this.host.opts;
        const { extra, logic, rest } = rule;
        const removes = removeAdditional === 'all';
        if (rule.flags & OBJECT && (ownProperties || (removes && rest !== false))) this.effects++;
        if (removes && schema.properties && rest === null) (rule.extra ??= {}).removeUndeclared = true;
        else if (extra?.patternProperties) extra.patternsRunOn ??= this.draft > 7 && rest === null && !extra.removeUndeclared;
        if (logic?.condition || extra?.patternProperties) (rule.extra ??= {}).isLocal = isLocal;
        if (extra?.propertyNames) extra.markName = markName;
        if (logic && logic.body !== ALWAYS) this.finish(logic.body, schema);
    }

    // The schema without the built-in keywords that are switched off or fed by the data.
    private inForce(schema: SchemaObject, at: At): SchemaObject {
        const entries = Object.entries(schema);
        const kept = entries.filter(([name]) => !this.isOff(schema, name, at) && !this.isFed(schema, name));
        return kept.length === entries.length ? schema : Object.fromEntries(kept);
    }

    isOff(schema: SchemaObject, name: string, at: At): unknown {
        const { opts, keywords } = this.host;
        if (opts.ignoreKeywordsWithRef && schema.$ref) return !/^(?:\$ref|type|nullable)$/.test(name);
        if (name !== 'type' && (this.table.get(name)?.flags ?? INDEXED) & INDEXED) return false;
        const { root, document } = at?.resource ?? { document: this.document };
        return keywords?.has(name) || (isAssertion(name) && !this.asserts(root?.$schema ? root : document.schema));
    }

    isFed(schema: SchemaObject, name: string): unknown {
        return this.host.opts.$data && schema[name]?.$data && TAKES_DATA.test(name);
    }

    // False if the schema's meta-schema leaves out the validation vocabulary.
    private asserts({ $schema }: Loose): boolean {
        const meta: Loose = typeof $schema === 'string' && !isMetaUri($schema) && this.lookup(withoutFragment($schema))?.schema;
        return !meta?.$vocabulary || Object.keys(meta.$vocabulary).some(uri => uri.endsWith('/validation'));
    }

    // Whether a schema has only annotations, apart from a $ref.
    private isEmpty(schema: SchemaObject): boolean {
        const { opts, keywords } = this.host;
        for (const name in schema) {
            const builtIn = (this.table.get(name)?.flags ?? INDEXED) !== INDEXED || (name === 'discriminator' && opts.discriminator);
            if (name !== '$ref' && (builtIn || name === 'type' || name === '$comment' || keywords?.get(name))) return false;
        }
        return true;
    }

    protected override enter(outer: At, resource: Resource): Scope {
        this.peers ??= this.host.built();
        if (resource !== outer?.resource) this.overrides ||= !this.asserts(resource.root) || !this.asserts(resource.document.schema);
        return super.enter(outer, resource);
    }

    protected override locate(from: Resource, ref: string): [AnySchema, Resource] {
        const { uriResolver } = this.host.opts;
        const custom = uriResolver && normalizeId(uriResolver.resolve(from.uri, normalizeId(ref)));
        const found = (custom && locate(this, from, ref, custom)) || locate(this, from, ref);
        if (!found) throw new MissingRefError(from.uri, ref, undefined, custom);
        return found;
    }

    // Like Ajv, it looks through a pointer to a schema that only refers onwards.
    override resolve(ref: string, dynamic: boolean, at: At, hops = 0): [Loose, Scope] {
        const found = super.resolve(ref, dynamic, at);
        const { $ref } = found[0];
        const onward = typeof $ref === 'string' && ref.includes('#/') && !/#[^/]/.test($ref) && hops < 32;
        return onward && this.isEmpty(found[0]) ? this.resolve($ref, false, found[1], hops + 1) : found;
    }

    override follow(ref: string, dynamic: boolean, at: At): Rule {
        const { coerceTypes, removeAdditional } = this.host.opts;
        const target = super.follow(ref, dynamic, at);
        if (!isInert(target)) this.doubts++;
        if (coerceTypes || removeAdditional) this.mutators++;
        return target;
    }

    protected target(schema: Loose, scope: Scope, ref: string, dynamic: boolean): Rule {
        const { origin, state, level } = this;
        // By the start of their schemaPath.
        const spellings: Map<string, [Rule, Origin]> = scope.targets.get(schema) ?? new Map();
        scope.targets.set(schema, spellings);
        // Strict mode and $data judge a target by where it is used, so each kind of use builds its own.
        const alone = state === null ? '#!' : '#';
        const inline = ref + (state === null ? '!' : state?.optional ? '?' : '') + ' '.repeat(level);
        const known = spellings.get(alone) ?? spellings.get(inline) ?? (spellings.size >= MAX_SPELLINGS && [...spellings.values()][0]);
        if (known && known[1] === origin) return known[0];
        if (known && known[1].rules) return this.borrow(...known);
        if (known) for (const [spelling, [, from]] of spellings) if (!from.rules && from !== origin) spellings.delete(spelling);
        // Ajv's schemaPath continues from the reference if the target is self-contained, and restarts at "#" otherwise.
        const { inlineRefs = true } = this.host.opts;
        const restarts = isContainer(schema) && (dynamic || sizeOf(schema) > (inlineRefs === true ? LARGE : inlineRefs || -1));
        const rule = this.reserve(schema, restarts ? '#' : ref);
        spellings.set(rule.keyword === '#' ? alone : inline, [rule, origin]);
        if (rule.keyword === '#') this.level = 0;
        this.rule(schema, null, rule.keyword, ref, scope, rule);
        this.level = level;
        return rule;
    }

    private borrow(target: Rule, { rules, contextual, effects, hooked }: Origin): Rule {
        (this.borrowed ??= new Set()).add(target);
        this.rules = Math.max(this.rules, rules!);
        const active = !isInert(target);
        if (active || this.host.opts.discriminator) this.contextual ||= contextual;
        if (active) this.hooked ||= hooked;
        if (active && effects) this.effects++;
        return target;
    }
}

const dividesWithin = (precision: number) => (v: number, of: number) => of !== 0 && !(Math.abs(Math.round(v / of) - v / of) > precision);
