import { UriTemplate } from '../../src/shared/uriTemplate';

describe('UriTemplate', () => {
    describe('isTemplate', () => {
        it('should return true for strings containing template expressions', () => {
            expect(UriTemplate.isTemplate('{foo}')).toBe(true);
            expect(UriTemplate.isTemplate('/users/{id}')).toBe(true);
            expect(UriTemplate.isTemplate('http://example.com/{path}/{file}')).toBe(true);
            expect(UriTemplate.isTemplate('/search{?q,limit}')).toBe(true);
        });

        it('should return false for strings without template expressions', () => {
            expect(UriTemplate.isTemplate('')).toBe(false);
            expect(UriTemplate.isTemplate('plain string')).toBe(false);
            expect(UriTemplate.isTemplate('http://example.com/foo/bar')).toBe(false);
            expect(UriTemplate.isTemplate('{}')).toBe(false); // Empty braces don't count
            expect(UriTemplate.isTemplate('{ }')).toBe(false); // Just whitespace doesn't count
        });
    });

    describe('simple string expansion', () => {
        it('should expand simple string variables', () => {
            const template = new UriTemplate('http://example.com/users/{username}');
            expect(template.expand({ username: 'fred' })).toBe('http://example.com/users/fred');
            expect(template.variableNames).toEqual(['username']);
        });

        it('should handle multiple variables', () => {
            const template = new UriTemplate('{x,y}');
            expect(template.expand({ x: '1024', y: '768' })).toBe('1024,768');
            expect(template.variableNames).toEqual(['x', 'y']);
        });

        it('should encode reserved characters', () => {
            const template = new UriTemplate('{var}');
            expect(template.expand({ var: 'value with spaces' })).toBe('value%20with%20spaces');
        });
    });

    describe('reserved expansion', () => {
        it('should not encode reserved characters with + operator', () => {
            const template = new UriTemplate('{+path}/here');
            expect(template.expand({ path: '/foo/bar' })).toBe('/foo/bar/here');
            expect(template.variableNames).toEqual(['path']);
        });
    });

    describe('fragment expansion', () => {
        it('should add # prefix and not encode reserved chars', () => {
            const template = new UriTemplate('X{#var}');
            expect(template.expand({ var: '/test' })).toBe('X#/test');
            expect(template.variableNames).toEqual(['var']);
        });
    });

    describe('label expansion', () => {
        it('should add . prefix', () => {
            const template = new UriTemplate('X{.var}');
            expect(template.expand({ var: 'test' })).toBe('X.test');
            expect(template.variableNames).toEqual(['var']);
        });
    });

    describe('path expansion', () => {
        it('should add / prefix', () => {
            const template = new UriTemplate('X{/var}');
            expect(template.expand({ var: 'test' })).toBe('X/test');
            expect(template.variableNames).toEqual(['var']);
        });
    });

    describe('query expansion', () => {
        it('should add ? prefix and name=value format', () => {
            const template = new UriTemplate('X{?var}');
            expect(template.expand({ var: 'test' })).toBe('X?var=test');
            expect(template.variableNames).toEqual(['var']);
        });
    });

    describe('form continuation expansion', () => {
        it('should add & prefix and name=value format', () => {
            const template = new UriTemplate('X{&var}');
            expect(template.expand({ var: 'test' })).toBe('X&var=test');
            expect(template.variableNames).toEqual(['var']);
        });
    });

    describe('path-style parameter expansion', () => {
        it('should add ; prefix and name=value format', () => {
            const template = new UriTemplate('file:///docs{;lang,version}');
            expect(template.variableNames).toEqual(['lang', 'version']);
            expect(template.expand({ lang: 'en', version: '2' })).toBe('file:///docs;lang=en;version=2');
            expect(template.match('file:///docs;lang=en;version=2')).toEqual({ lang: 'en', version: '2' });
        });

        it('should follow the RFC 6570 section 3.2.7 examples', () => {
            const variables = { x: '1024', y: '768', empty: '', list: ['red', 'green', 'blue'] };
            expect(new UriTemplate('{;x,y}').expand(variables)).toBe(';x=1024;y=768');
            expect(new UriTemplate('{;x,y,empty}').expand(variables)).toBe(';x=1024;y=768;empty');
            expect(new UriTemplate('{;x,y,undef}').expand(variables)).toBe(';x=1024;y=768');
            expect(new UriTemplate('{;list}').expand(variables)).toBe(';list=red,green,blue');
            expect(new UriTemplate('{;list*}').expand(variables)).toBe(';list=red;list=green;list=blue');
        });

        it('should explode only the variables marked with *', () => {
            const template = new UriTemplate('{;a,b*}');
            const uri = template.expand({ a: ['x', 'y'], b: ['z'] });
            expect(uri).toBe(';a=x,y;b=z');
            expect(template.match(uri)).toEqual({ a: ['x', 'y'], b: 'z' });
        });

        it('should apply * to each occurrence of a repeated variable independently', () => {
            const variables = { a: ['x', 'y'] };
            expect(new UriTemplate('{;a,a*}').expand(variables)).toBe(';a=x,y;a=x;a=y');
            expect(new UriTemplate('{;a*,a}').expand(variables)).toBe(';a=x;a=y;a=x,y');
        });

        it('should match a parameter that expands without a value', () => {
            const template = new UriTemplate('{;x,empty}');
            expect(template.match(template.expand({ x: '1024', empty: '' }))).toEqual({ x: '1024', empty: '' });
        });
    });

    describe('empty list expansion', () => {
        it('should treat a list with zero members as undefined', () => {
            expect(new UriTemplate('{/segments}').expand({ segments: [] })).toBe('');
            expect(new UriTemplate('/search{?tags}').expand({ tags: [] })).toBe('/search');
            expect(new UriTemplate('/search{?q}{&tags}').expand({ q: 'mcp', tags: [] })).toBe('/search?q=mcp');
            expect(new UriTemplate('X{.list}').expand({ list: [] })).toBe('X');
            expect(new UriTemplate('X{#list}').expand({ list: [] })).toBe('X');
            expect(new UriTemplate('X{;list}').expand({ list: [] })).toBe('X');
            expect(new UriTemplate('{x,list}').expand({ x: '1024', list: [] })).toBe('1024');
        });
    });

    describe('matching', () => {
        it('should match spaces and non-ASCII literal text as written or percent-encoded', () => {
            const template = new UriTemplate('notes:le café/{page}');
            expect(template.match('notes:le café/menu')).toEqual({ page: 'menu' });
            expect(template.match('notes:le caf%C3%A9/menu')).toEqual({ page: 'menu' });
            expect(template.match('notes:le%20caf%C3%A9/menu')).toEqual({ page: 'menu' });
            expect(template.match('notes:le%20caf%C3%A9%2Fmenu')).toBeNull();
        });

        it('should match a separator within a path segment only as written', () => {
            const template = new UriTemplate('notes:{date} {title}');
            const uri = template.expand({ date: '2026-01-05', title: 'Team sync' });
            expect(template.match(uri)).toEqual({ date: '2026-01-05', title: 'Team%20sync' });
            expect(template.match('notes:2026-01-05%20Team%20sync')).toBeNull();
        });

        it('should match an encoded path segment between two variables', () => {
            const template = new UriTemplate('notes://{user}/Team Notes/{page}');
            expect(template.match('notes://ana/Team%20Notes/Q3%20plan')).toEqual({ user: 'ana', page: 'Q3%20plan' });
        });

        it('should match literal text that cannot be percent-encoded', () => {
            expect(new UriTemplate('/\uD83D/{page}').match('/\uD83D/menu')).toEqual({ page: 'menu' });
        });

        it('should match simple strings and extract variables', () => {
            const template = new UriTemplate('http://example.com/users/{username}');
            const match = template.match('http://example.com/users/fred');
            expect(match).toEqual({ username: 'fred' });
        });

        it('should match multiple variables', () => {
            const template = new UriTemplate('/users/{username}/posts/{postId}');
            const match = template.match('/users/fred/posts/123');
            expect(match).toEqual({ username: 'fred', postId: '123' });
        });

        it.each([
            ['{a,b,c}', 'x,y,z', { a: 'x', b: 'y', c: 'z' }],
            ['{a,b,c}', 'x,y', { a: 'x', b: 'y' }],
            ['{a,b}/{c}', 'x/z', { a: 'x', c: 'z' }],
            ['{a,b}{?q}', 'x,y?q=z', { a: 'x', b: 'y', q: 'z' }],
            ['{a,b},{c*}', 'x,y,z', { a: 'x', c: ['y', 'z'] }],
            ['{a,b}', 'x,', { a: 'x', b: '' }],
            ['{a,b,c}', 'x,,z', { a: 'x', b: '', c: 'z' }],
            ['{a,b}', ',y', null],
            ['{a,b}', 'x,y,z', null],
            ['{a,b}', 'x/y', null],
            ['{+a,b}', 'x/y,z', { a: 'x/y,z' }],
            ['{a*,b}', 'x,y,z', { a: ['x', 'y', 'z'] }]
        ])('should match multi-variable %s against %s as %j', (template, uri, expected) => {
            expect(new UriTemplate(template).match(uri)).toStrictEqual(expected);
        });

        it('should keep an expanded value that contains a comma in one variable', () => {
            const template = new UriTemplate('/users/{id,format}');
            expect(template.match(template.expand({ id: 'Doe,John' }))).toStrictEqual({ id: 'Doe%2CJohn' });
            expect(new UriTemplate('{+a,b}').expand({ a: 'x,y', b: 'z' })).toBe('x,y,z');
        });

        it('should return null for non-matching URIs', () => {
            const template = new UriTemplate('/users/{username}');
            const match = template.match('/posts/123');
            expect(match).toBeNull();
        });

        it('should handle exploded arrays', () => {
            const template = new UriTemplate('{/list*}');
            const match = template.match('/red,green,blue');
            expect(match).toEqual({ list: ['red', 'green', 'blue'] });
        });
    });

    describe('edge cases', () => {
        it('should handle empty variables', () => {
            const template = new UriTemplate('{empty}');
            expect(template.expand({})).toBe('');
            expect(template.expand({ empty: '' })).toBe('');
        });

        it('should handle undefined variables', () => {
            const template = new UriTemplate('{a}{b}{c}');
            expect(template.expand({ b: '2' })).toBe('2');
        });

        it('should handle special characters in variable names', () => {
            const template = new UriTemplate('{$var_name}');
            expect(template.expand({ $var_name: 'value' })).toBe('value');
        });
    });

    describe('complex patterns', () => {
        it('should handle nested path segments', () => {
            const template = new UriTemplate('/api/{version}/{resource}/{id}');
            expect(
                template.expand({
                    version: 'v1',
                    resource: 'users',
                    id: '123'
                })
            ).toBe('/api/v1/users/123');
            expect(template.variableNames).toEqual(['version', 'resource', 'id']);
        });

        it('should handle query parameters with arrays', () => {
            const template = new UriTemplate('/search{?tags*}');
            expect(
                template.expand({
                    tags: ['nodejs', 'typescript', 'testing']
                })
            ).toBe('/search?tags=nodejs,typescript,testing');
            expect(template.variableNames).toEqual(['tags']);
        });

        it('should handle multiple query parameters', () => {
            const template = new UriTemplate('/search{?q,page,limit}');
            expect(
                template.expand({
                    q: 'test',
                    page: '1',
                    limit: '10'
                })
            ).toBe('/search?q=test&page=1&limit=10');
            expect(template.variableNames).toEqual(['q', 'page', 'limit']);
        });
    });

    describe('matching complex patterns', () => {
        it('should match nested path segments', () => {
            const template = new UriTemplate('/api/{version}/{resource}/{id}');
            const match = template.match('/api/v1/users/123');
            expect(match).toEqual({
                version: 'v1',
                resource: 'users',
                id: '123'
            });
            expect(template.variableNames).toEqual(['version', 'resource', 'id']);
        });

        it('should match query parameters', () => {
            const template = new UriTemplate('/search{?q}');
            const match = template.match('/search?q=test');
            expect(match).toEqual({ q: 'test' });
            expect(template.variableNames).toEqual(['q']);
        });

        it('should match multiple query parameters', () => {
            const template = new UriTemplate('/search{?q,page}');
            const match = template.match('/search?q=test&page=1');
            expect(match).toEqual({ q: 'test', page: '1' });
            expect(template.variableNames).toEqual(['q', 'page']);
        });

        it('should handle partial matches correctly', () => {
            const template = new UriTemplate('/users/{id}');
            expect(template.match('/users/123/extra')).toBeNull();
            expect(template.match('/users')).toBeNull();
        });
    });

    describe('security and edge cases', () => {
        it('should handle extremely long input strings', () => {
            const longString = 'x'.repeat(100_000);
            const template = new UriTemplate(`/api/{param}`);
            expect(template.expand({ param: longString })).toBe(`/api/${longString}`);
            expect(template.match(`/api/${longString}`)).toEqual({ param: longString });
        });

        it('should handle deeply nested template expressions', () => {
            const template = new UriTemplate('{a}{b}{c}{d}{e}{f}{g}{h}{i}{j}'.repeat(1000));
            expect(() =>
                template.expand({
                    a: '1',
                    b: '2',
                    c: '3',
                    d: '4',
                    e: '5',
                    f: '6',
                    g: '7',
                    h: '8',
                    i: '9',
                    j: '0'
                })
            ).not.toThrow();
        });

        it('should handle malformed template expressions', () => {
            expect(() => new UriTemplate('{unclosed')).toThrow();
            expect(() => new UriTemplate('{}')).not.toThrow();
            expect(() => new UriTemplate('{,}')).not.toThrow();
            expect(() => new UriTemplate('{a}{')).toThrow();
        });

        it('should handle pathological regex patterns', () => {
            const template = new UriTemplate('/api/{param}');
            // Create a string that could cause catastrophic backtracking
            const input = '/api/' + 'a'.repeat(100_000);
            expect(() => template.match(input)).not.toThrow();
        });

        it('should handle invalid UTF-8 sequences', () => {
            const template = new UriTemplate('/api/{param}');
            const invalidUtf8 = '���';
            expect(() => template.expand({ param: invalidUtf8 })).not.toThrow();
            expect(() => template.match(`/api/${invalidUtf8}`)).not.toThrow();
        });

        it('should handle template/URI length mismatches', () => {
            const template = new UriTemplate('/api/{param}');
            expect(template.match('/api/')).toBeNull();
            expect(template.match('/api')).toBeNull();
            expect(template.match('/api/value/extra')).toBeNull();
        });

        it('should handle repeated operators', () => {
            const template = new UriTemplate('{?a}{?b}{?c}');
            expect(template.expand({ a: '1', b: '2', c: '3' })).toBe('?a=1&b=2&c=3');
            expect(template.variableNames).toEqual(['a', 'b', 'c']);
        });

        it('should handle overlapping variable names', () => {
            const template = new UriTemplate('{var}{vara}');
            expect(template.expand({ var: '1', vara: '2' })).toBe('12');
            expect(template.variableNames).toEqual(['var', 'vara']);
        });

        it('should handle empty segments', () => {
            const template = new UriTemplate('///{a}////{b}////');
            expect(template.expand({ a: '1', b: '2' })).toBe('///1////2////');
            expect(template.match('///1////2////')).toEqual({ a: '1', b: '2' });
            expect(template.variableNames).toEqual(['a', 'b']);
        });

        it('should handle maximum template expression limit', () => {
            // Create a template with many expressions
            const expressions = Array.from({ length: 10_000 }).fill('{param}').join('');
            expect(() => new UriTemplate(expressions)).not.toThrow();
        });

        it('should handle maximum variable name length', () => {
            const longName = 'a'.repeat(10_000);
            const template = new UriTemplate(`{${longName}}`);
            const vars: Record<string, string> = { [longName]: 'value' };
            expect(() => template.expand(vars)).not.toThrow();
        });

        it('should not be vulnerable to ReDoS with exploded path patterns', () => {
            // Test for ReDoS vulnerability (CVE-2026-0621)
            // See: https://github.com/modelcontextprotocol/typescript-sdk/issues/965
            const template = new UriTemplate('{/id*}');
            const maliciousPayload = '/' + ','.repeat(50);

            const startTime = Date.now();
            template.match(maliciousPayload);
            const elapsed = Date.now() - startTime;

            // Should complete in under 100ms, not hang for seconds
            expect(elapsed).toBeLessThan(100);
        });

        it('should not be vulnerable to ReDoS with exploded simple patterns', () => {
            // Test for ReDoS vulnerability with simple exploded operator
            const template = new UriTemplate('{id*}');
            const maliciousPayload = ','.repeat(50);

            const startTime = Date.now();
            template.match(maliciousPayload);
            const elapsed = Date.now() - startTime;

            // Should complete in under 100ms, not hang for seconds
            expect(elapsed).toBeLessThan(100);
        });
    });
});
