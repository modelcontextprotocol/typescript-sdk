// Claude-authored implementation of RFC 6570 URI Templates

export type Variables = Record<string, string | string[]>;

const MAX_TEMPLATE_LENGTH = 1_000_000; // 1MB
const MAX_VARIABLE_LENGTH = 1_000_000; // 1MB
const MAX_TEMPLATE_EXPRESSIONS = 10_000;
const MAX_REGEX_LENGTH = 1_000_000; // 1MB

// RFC 6570 section 2.3: a list with zero members is undefined.
const isDefined = (value: string | string[] | undefined): value is string | string[] =>
    value !== undefined && !(Array.isArray(value) && value.length === 0);

type ExpressionPart = {
    name: string;
    operator: string;
    names: string[];
    exploded: boolean;
    // Names marked with the explode modifier (*); in {;a,b*} only b is exploded.
    explodedNames: string[];
};

export class UriTemplate {
    /**
     * Returns true if the given string contains any URI template expressions.
     * A template expression is a sequence of characters enclosed in curly braces,
     * like `{foo}` or `{?bar}`.
     */
    static isTemplate(str: string): boolean {
        // Look for any sequence of characters between curly braces
        // that isn't just whitespace
        return /\{[^}\s]+\}/.test(str);
    }

    private static validateLength(str: string, max: number, context: string): void {
        if (str.length > max) {
            throw new Error(`${context} exceeds maximum length of ${max} characters (got ${str.length})`);
        }
    }
    private readonly template: string;
    private readonly parts: Array<string | ExpressionPart>;

    get variableNames(): string[] {
        return this.parts.flatMap(part => (typeof part === 'string' ? [] : part.names));
    }

    constructor(template: string) {
        UriTemplate.validateLength(template, MAX_TEMPLATE_LENGTH, 'Template');
        this.template = template;
        this.parts = this.parse(template);
    }

    toString(): string {
        return this.template;
    }

    private parse(template: string): Array<string | ExpressionPart> {
        const parts: Array<string | ExpressionPart> = [];
        let currentText = '';
        let i = 0;
        let expressionCount = 0;

        while (i < template.length) {
            if (template[i] === '{') {
                if (currentText) {
                    parts.push(currentText);
                    currentText = '';
                }
                const end = template.indexOf('}', i);
                if (end === -1) throw new Error('Unclosed template expression');

                expressionCount++;
                if (expressionCount > MAX_TEMPLATE_EXPRESSIONS) {
                    throw new Error(`Template contains too many expressions (max ${MAX_TEMPLATE_EXPRESSIONS})`);
                }

                const expr = template.slice(i + 1, end);
                const operator = this.getOperator(expr);
                const exploded = expr.includes('*');
                const names = this.getNames(expr);
                const explodedNames = expr
                    .slice(operator.length)
                    .split(',')
                    .filter(token => token.includes('*'))
                    .map(token => token.replace('*', '').trim());
                const name = names[0]!;

                // Validate variable name length
                for (const name of names) {
                    UriTemplate.validateLength(name, MAX_VARIABLE_LENGTH, 'Variable name');
                }

                parts.push({ name, operator, names, exploded, explodedNames });
                i = end + 1;
            } else {
                currentText += template[i];
                i++;
            }
        }

        if (currentText) {
            parts.push(currentText);
        }

        return parts;
    }

    private getOperator(expr: string): string {
        const operators = ['+', '#', '.', '/', ';', '?', '&'];
        return operators.find(op => expr.startsWith(op)) || '';
    }

    private getNames(expr: string): string[] {
        const operator = this.getOperator(expr);
        return expr
            .slice(operator.length)
            .split(',')
            .map(name => name.replace('*', '').trim())
            .filter(name => name.length > 0);
    }

    private encodeValue(value: string, operator: string): string {
        UriTemplate.validateLength(value, MAX_VARIABLE_LENGTH, 'Variable value');
        if (operator === '+' || operator === '#') {
            return encodeURI(value);
        }
        return encodeURIComponent(value);
    }

    private expandPart(part: ExpressionPart, variables: Variables): string {
        if (part.operator === '?' || part.operator === '&') {
            const pairs = part.names
                .map(name => {
                    const value = variables[name];
                    if (!isDefined(value)) return '';
                    const encoded = Array.isArray(value)
                        ? value.map(v => this.encodeValue(v, part.operator)).join(',')
                        : this.encodeValue(value.toString(), part.operator);
                    return `${name}=${encoded}`;
                })
                .filter(pair => pair.length > 0);

            if (pairs.length === 0) return '';
            const separator = part.operator === '?' ? '?' : '&';
            return separator + pairs.join('&');
        }

        if (part.operator === ';') {
            return part.names
                .map(name => {
                    const value = variables[name];
                    if (!isDefined(value)) return '';
                    const encoded = (Array.isArray(value) ? value : [value]).map(v => this.encodeValue(v, part.operator));
                    // Exploded, each list member becomes its own parameter.
                    const values = part.explodedNames.includes(name) ? encoded : [encoded.join(',')];
                    return values.map(v => (v ? `;${name}=${v}` : `;${name}`)).join('');
                })
                .join('');
        }

        if (part.names.length > 1) {
            const values = part.names.map(name => variables[name]).filter(v => isDefined(v));
            if (values.length === 0) return '';
            const items = values.map(v => (Array.isArray(v) ? v[0] : v));
            if (part.operator !== '' || part.exploded) return items.join(',');
            // match() splits {a,b} on commas, so a comma inside a value must be escaped.
            return items.map(item => String(item ?? '').replaceAll(',', '%2C')).join(',');
        }

        const value = variables[part.name];
        if (!isDefined(value)) return '';

        const values = Array.isArray(value) ? value : [value];
        const encoded = values.map(v => this.encodeValue(v, part.operator));

        switch (part.operator) {
            case '': {
                return encoded.join(',');
            }
            case '+': {
                return encoded.join(',');
            }
            case '#': {
                return '#' + encoded.join(',');
            }
            case '.': {
                return '.' + encoded.join('.');
            }
            case '/': {
                return '/' + encoded.join('/');
            }
            default: {
                return encoded.join(',');
            }
        }
    }

    expand(variables: Variables): string {
        let result = '';
        let hasQueryParam = false;

        for (const part of this.parts) {
            if (typeof part === 'string') {
                result += part;
                continue;
            }

            const expanded = this.expandPart(part, variables);
            if (!expanded) continue;

            // Convert ? to & if we already have a query parameter
            result += (part.operator === '?' || part.operator === '&') && hasQueryParam ? expanded.replace('?', '&') : expanded;

            if (part.operator === '?' || part.operator === '&') {
                hasQueryParam = true;
            }
        }

        return result;
    }

    private escapeRegExp(str: string): string {
        return str.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    }

    private literalToRegExp(literal: string): string {
        // A URI percent-encodes spaces and non-ASCII characters (RFC 6570 section 3.1); lone surrogates have no encoding.
        return this.escapeRegExp(literal).replaceAll(/[^!-~\uD800-\uDFFF]/gu, char => `(?:${char}|${encodeURIComponent(char)})`);
    }

    private partToRegExp(part: ExpressionPart): Array<{ pattern: string; name: string; splitInto?: string[] }> {
        const patterns: Array<{ pattern: string; name: string }> = [];

        // Validate variable name length for matching
        for (const name of part.names) {
            UriTemplate.validateLength(name, MAX_VARIABLE_LENGTH, 'Variable name');
        }

        if (part.operator === '?' || part.operator === '&') {
            for (let i = 0; i < part.names.length; i++) {
                const name = part.names[i]!;
                const prefix = i === 0 ? '\\' + part.operator : '&';
                patterns.push({
                    pattern: prefix + this.escapeRegExp(name) + '=([^&]+)',
                    name
                });
            }
            return patterns;
        }

        if (part.operator === ';') {
            for (const name of part.names) {
                patterns.push({
                    pattern: ';' + this.escapeRegExp(name) + '(?:=([^;/?#]*))?',
                    name
                });
            }
            return patterns;
        }

        if (part.operator === '' && !part.exploded && part.names.length > 1) {
            // Undefined variables expand to nothing (RFC 6570 section 3.2.1), so there may be fewer values than names.
            return [{ pattern: `([^/,]+(?:,[^/,]*){0,${part.names.length - 1}}?)`, name: part.name, splitInto: part.names }];
        }

        let pattern: string;
        const name = part.name;

        switch (part.operator) {
            case '': {
                pattern = part.exploded ? '([^/,]+(?:,[^/,]+)*)' : '([^/,]+)';
                break;
            }
            case '+':
            case '#': {
                pattern = '(.+)';
                break;
            }
            case '.': {
                pattern = String.raw`\.([^/,]+)`;
                break;
            }
            case '/': {
                pattern = '/' + (part.exploded ? '([^/,]+(?:,[^/,]+)*)' : '([^/,]+)');
                break;
            }
            default: {
                pattern = '([^/]+)';
            }
        }

        patterns.push({ pattern, name });
        return patterns;
    }

    match(uri: string): Variables | null {
        UriTemplate.validateLength(uri, MAX_TEMPLATE_LENGTH, 'URI');
        let pattern = '^';
        const names: Array<{ name: string; exploded: boolean; splitInto?: string[] }> = [];

        for (const [index, part] of this.parts.entries()) {
            if (typeof part === 'string') {
                // Once encoded, a separator within a path segment can't be told apart from the values around it.
                const isSeparator = index > 0 && index < this.parts.length - 1 && !part.includes('/');
                pattern += isSeparator ? this.escapeRegExp(part) : this.literalToRegExp(part);
            } else {
                const patterns = this.partToRegExp(part);
                for (const { pattern: partPattern, name, splitInto } of patterns) {
                    pattern += partPattern;
                    names.push({ name, exploded: part.exploded, splitInto });
                }
            }
        }

        pattern += '$';
        UriTemplate.validateLength(pattern, MAX_REGEX_LENGTH, 'Generated regex pattern');
        const regex = new RegExp(pattern);
        const match = uri.match(regex);

        if (!match) return null;

        const result: Variables = {};
        for (const [i, name_] of names.entries()) {
            const { name, exploded, splitInto } = name_!;
            // A `;` parameter expanded from an empty string has no `=` group.
            const value = match[i + 1] ?? '';
            if (splitInto) {
                for (const [j, item] of value.split(',').entries()) result[splitInto[j]!] = item;
                continue;
            }
            const cleanName = name.replace('*', '');

            result[cleanName] = exploded && value.includes(',') ? value.split(',') : value;
        }

        return result;
    }
}
