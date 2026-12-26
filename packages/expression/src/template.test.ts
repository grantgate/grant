// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
    type ConfigNode,
    parseTemplate,
    parseTimestamp,
    type RenderOptions,
    render,
    SecretRef,
    SecretString
} from './template.ts'

const activation = {
    release: {
        tag: 'v1.4.0',
        authors: [{ name: 'Ann' }, { name: 'Bob' }],
        changes: [{ title: 'a' }, { title: 'b' }, { title: 'c' }, { title: 'd' }],
        commit: { message: 'แก้ไขหน้าล็อกอิน and more text here' },
        fields: { ticket: 'ACME-1', priority: 2 },
        deployments: { 'pre-prod': { status: 'succeeded' } },
        empty: '',
        nothing: null
    },
    project: { slug: 'acme-app' },
    environment: { name: 'Production' },
    inputs: { percentage: 25, dry_run: true, reason: '  rollout  ' },
    run: { startedAt: new Date('2026-12-07T07:05:00Z'), number: 42 },
    actor: { login: 'ann' }
}

const mapping: RenderOptions = { context: 'mapping', target: 'body-json' }
const card: RenderOptions = { context: 'card', target: 'text', timezone: 'Asia/Bangkok' }
const display: RenderOptions = { context: 'result', target: 'text', timezone: 'Asia/Bangkok' }
const value = (node: ConfigNode, options: RenderOptions = mapping) => render(node, activation, options).value
const error = (node: ConfigNode, options: RenderOptions = mapping) =>
    render(node, activation, options).error?.code

const node = globalThis as unknown as {
    process: {
        memoryUsage(): { heapUsed: number }
        getBuiltinModule(id: 'node:v8'): { setFlagsFromString(flags: string): void }
        getBuiltinModule(id: 'node:vm'): { runInNewContext(code: string): () => void }
    }
}
node.process.getBuiltinModule('node:v8').setFlagsFromString('--expose-gc')
const collect = node.process.getBuiltinModule('node:vm').runInNewContext('gc')

describe('parseTemplate', () => {
    it('keeps a long text, and a long argument, each in one piece', () => {
        const held = () => {
            collect()

            return node.process.memoryUsage().heapUsed
        }
        const before = held()
        const long = 'x'.repeat(9000)
        const read = Array.from({ length: 50 }, (_, at) => [
            parseTemplate(`${at}${long}`),
            parseTemplate(`{{ release.tag | default("${at}${long}") }}`)
        ])

        // Some 2 MB, with the sources. Put together a character at a time, it was some 30.
        expect(held() - before).toBeLessThan(10_000_000)
        expect(read.flat().every(({ ast }) => ast)).toBe(true)
    })

    it('keeps nothing of what is too long to be read', () => {
        const long = 'a'.repeat(10_001)
        const first = parseTemplate(long)

        expect(first.issues).toMatchObject([{ code: 'TPL-132' }])
        expect(parseTemplate(long)).not.toBe(first)
    })

    it('splits text, escapes and interpolations', () => {
        expect(parseTemplate('a \\{{ b }} {{ release.tag | lower }}').ast?.parts).toEqual([
            { kind: 'text', value: 'a {{ b }} ' },
            {
                kind: 'interpolation',
                path: ['release', 'tag'],
                filters: [{ name: 'lower', args: [] }],
                range: { start: 11, end: 36 }
            }
        ])
    })

    it('parses brackets, quoted keys, slug keys and literal arguments', () => {
        const [part] = parseTemplate(
            `{{ release.deployments["pre-prod"].list[2].pre-prod | default('it\\'s') | slice(0, -1) }}`
        ).ast?.parts ?? [undefined]
        expect(part).toMatchObject({
            path: ['release', 'deployments', 'pre-prod', 'list', 2, 'pre-prod'],
            filters: [
                { name: 'default', args: ["it's"] },
                { name: 'slice', args: [0, -1] }
            ]
        })
    })

    it('allows }} inside quoted filter arguments', () => {
        expect(parseTemplate(`{{ a | default('}}') }}!`).ast?.parts).toMatchObject([
            { filters: [{ name: 'default', args: ['}}'] }] },
            { kind: 'text', value: '!' }
        ])
    })

    it.each([
        ['{{ release.tag', 'TPL-100'],
        ["{{ a | default('x }}", 'TPL-100'],
        ['{{   }}', 'TPL-101'],
        ['{{ release.__proto__ }}', 'TPL-102'],
        ['{{ release["constructor"] }}', 'TPL-102'],
        ['{{ release.tag + 1 }}', 'TPL-102'],
        ['{{ release[-1] }}', 'TPL-102'],
        ['{{ release.tag | shout }}', 'TPL-103'],
        ['{{ release.tag | truncate }}', 'TPL-104'],
        ['{{ release.tag | lower(1) }}', 'TPL-104'],
        ['{{ release.tag | default(release.x) }}', 'TPL-104'],
        ['{{ a | lower | lower | lower | lower | lower | lower }}', 'TPL-104'],
        [`${'{{ a }}'.repeat(201)}`, 'TPL-140'],
        ['x'.repeat(10_001), 'TPL-132']
    ])('%s → %s', (source, code) => {
        expect(parseTemplate(source).issues[0]?.code).toBe(code)
    })
})

describe('render', () => {
    it('keeps the type of a whole-value interpolation in JSON bodies', () => {
        expect(
            value({
                percentage: '{{ inputs.percentage }}',
                dry: '{{ inputs.dry_run }}',
                fields: '{{ release.fields }}',
                label: 'rollout-{{ inputs.percentage }}',
                list: ['{{ run.number }}', 7, null, false]
            })
        ).toEqual({
            percentage: 25,
            dry: true,
            fields: { ticket: 'ACME-1', priority: 2 },
            label: 'rollout-25',
            list: [42, 7, null, false]
        })
    })

    it('turns every leaf into a string for workflow inputs', () => {
        expect(
            value(
                {
                    percentage: '{{ inputs.percentage }}',
                    fields: '{{ release.fields }}',
                    at: '{{ run.startedAt }}'
                },
                { context: 'mapping', target: 'inputs' }
            )
        ).toEqual({
            percentage: '25',
            fields: '{"priority":2,"ticket":"ACME-1"}',
            at: '2026-12-07T07:05:00Z'
        })
    })

    it('keeps keys literal', () => {
        expect(value({ '{{ release.tag }}': 'x' })).toEqual({ '{{ release.tag }}': 'x' })
    })

    it('never renders a value twice', () => {
        const nested = { ...activation, inputs: { reason: '{{ secrets.TOKEN }} {{ actor.login }}' } }
        expect(render('{{ inputs.reason }}', nested, mapping).value).toBe(
            '{{ secrets.TOKEN }} {{ actor.login }}'
        )
    })

    it('reports missing values in strict contexts unless a default is given', () => {
        expect(error('{{ release.missing }}')).toBe('TPL-111')
        expect(error('{{ release.tag.length }}')).toBe('TPL-111')
        expect(error('{{ release.changes[9] }}')).toBe('TPL-111')
        expect(value('{{ release.missing | default("n/a") }}')).toBe('n/a')
        expect(value('{{ release.missing | upper | default("n/a") }}')).toBe('n/a')
        expect(value('{{ release.empty | default("n/a") }}')).toBe('n/a')
        expect(value('{{ release.nothing }}')).toBeNull()
    })

    it('renders missing values as blanks in lenient contexts', () => {
        expect(value('[{{ release.missing }}]', card)).toBe('[]')
    })

    it('reads own properties only', () => {
        expect(error('{{ release.tag.toString }}')).toBe('TPL-111')
        expect(error('{{ release.hasOwnProperty }}')).toBe('TPL-111')
        expect(error('{{ release.authors.length }}')).toBe('TPL-111')
    })

    it('checks namespaces against the context', () => {
        expect(error('{{ actor.login }}', { context: 'rule.reason', target: 'text' })).toBe('TPL-110')
        expect(error('{{ secret.x }}')).toBe('TPL-110')
        expect(value('{{ release.tag }}', { context: 'rule.reason', target: 'text' })).toBe('v1.4.0')
    })
})

describe('filters', () => {
    it.each([
        ['{{ environment.name | lower }}', 'production'],
        ['{{ project.slug | upper }}', 'ACME-APP'],
        ['{{ inputs.reason | trim }}', 'rollout'],
        ['{{ inputs.percentage | upper }}', '25'],
        ['{{ release.authors | join }}', 'Ann, Bob'],
        ['{{ release.authors | join(" & ") }}', 'Ann & Bob'],
        ['{{ release.changes | slice(0, 2) | join }}', '{"title":"a"}, {"title":"b"}'],
        ['{{ release.tag | slice(1) }}', '1.4.0'],
        ['{{ release.fields | json }}', '{"priority":2,"ticket":"ACME-1"}'],
        ['{{ release.commit.message | truncate(8) }}', 'แก้ไขหน้า…'],
        ['{{ release.commit.message | truncate(8, "") }}', 'แก้ไขหน้าล็'],
        ['{{ release.tag | truncate(50) }}', 'v1.4.0'],
        ['{{ run.startedAt | date }}', '2026-12-07T07:05:00Z'],
        ['{{ run.startedAt | date("datetime") }}', '2026-12-07 14:05'],
        ['{{ run.startedAt | date("date", "UTC") }}', '2026-12-07'],
        ['{{ run.startedAt | date("time", "America/New_York") }}', '02:05'],
        ['{{ run.startedAt | date("YYYY/MM/DD HH:mm:ss Z") }}', '2026/12/07 14:05:00 +07:00'],
        ['{{ run.startedAt | date("HH:mm Z", "UTC") }}', '07:05 Z'],
        ['{{ run.startedAt | date("constructor") }}', 'constructor'],
        ['{{ run.startedAt | date("__proto__") }}', '__proto__'],
        ['{{ release.nothing | lower | default("-") }}', '-']
    ])('%s → %s', (source, expected) => {
        expect(value(source, display)).toBe(expected)
    })

    it('truncates by grapheme, never inside a Thai vowel or an emoji', () => {
        const family = ['👨', '👩', '👧', '👦'].join(String.fromCodePoint(0x200d))
        const thai = { ...activation, release: { tag: `${family}${family}${family}`, note: 'กี่ที่นี่' } }
        expect(render('{{ release.tag | truncate(2, "") }}', thai, card).value).toBe(`${family}${family}`)
        expect(render('{{ release.note | truncate(2, "") }}', thai, card).value).toBe('กี่ที่')
    })

    it.each([
        ['{{ release.fields | lower }}', 'TPL-133'],
        ['{{ release.tag | join }}', 'TPL-133'],
        ['{{ release.tag | truncate(1.5) }}', 'TPL-104'],
        ['{{ release.tag | date }}', 'TPL-133'],
        ['{{ run.startedAt | date("iso", "Mars/Olympus") }}', 'TPL-104']
    ])('%s → %s', (source, code) => {
        expect(error(source, card)).toBe(code)
    })
})

describe('targets', () => {
    const http = (target: RenderOptions['target'], secrets = false): RenderOptions => ({
        context: 'executor.config',
        target,
        field: { secrets }
    })

    it('encodes each interpolation in a URL path', () => {
        const nested = { ...activation, inputs: { ref: '../admin?x=1#y' } }
        expect(render('/deploy/{{ inputs.ref }}', nested, http('url')).value).toBe(
            '/deploy/..%2Fadmin%3Fx%3D1%23y'
        )
    })

    it('requires a URL path to start with literal / and have no fragment', () => {
        expect(error('{{ project.slug }}/x', http('url'))).toBe('TPL-131')
        expect(error('https://evil.example/{{ project.slug }}', http('url'))).toBe('TPL-131')
        expect(error('/x#frag', http('url'))).toBe('TPL-131')
    })

    it('refuses line breaks and control characters in headers', () => {
        const nested = { ...activation, inputs: { value: 'a\r\nX-Injected: 1' } }
        expect(render('{{ inputs.value }}', nested, http('header')).error?.code).toBe('TPL-130')
        expect(render('ok\t{{ project.slug }}', activation, http('header')).value).toBe('ok\tacme-app')
        expect(render({ a: 1 }, activation, http('header')).error?.code).toBe('TPL-133')
    })

    it('encodes form bodies, repeating keys for lists', () => {
        expect(
            value(
                { tag: '{{ release.tag }}', who: ['a b', "x&y=!'()~"] },
                { context: 'mapping', target: 'body-form' }
            )
        ).toBe('tag=v1.4.0&who=a+b&who=x%26y%3D%21%27%28%29%7E')
    })

    it('strips bidi controls from values shown to people', () => {
        const nested = { ...activation, release: { tag: 'v1\u202Egnp.exe\u2066' } }
        expect(render('Tag {{ release.tag }}', nested, card).value).toBe('Tag v1gnp.exe')
    })

    it('limits rendered size per target', () => {
        const nested = { ...activation, inputs: { big: 'x'.repeat(9000) } }
        expect(render('{{ inputs.big }}', nested, http('header')).error?.code).toBe('TPL-132')
        expect(render('{{ inputs.big }}', nested, http('body-json')).value).toHaveLength(9000)
    })
})

describe('secrets', () => {
    const header: RenderOptions = { context: 'executor.config', target: 'header', field: { secrets: true } }

    it('renders references, never values', () => {
        const secrets = { TOKEN: 'super-secret' }
        expect(render('{{ secrets.TOKEN }}', { ...activation, secrets }, header).value).toEqual(
            new SecretRef('TOKEN')
        )

        const mixed = render('Bearer {{ secrets.TOKEN }}', { ...activation, secrets }, header).value
        expect(mixed).toEqual(new SecretString(['Bearer ', new SecretRef('TOKEN')]))
        expect(JSON.stringify(mixed)).not.toContain('super-secret')
        expect(String(mixed)).toBe('Bearer ••••')
    })

    it('is refused outside the fields that allow it', () => {
        expect(error('{{ secrets.TOKEN }}', { context: 'executor.config', target: 'body-json' })).toBe(
            'TPL-120'
        )
        expect(
            error('{{ secrets.TOKEN }}', { context: 'mapping', target: 'inputs', field: { secrets: true } })
        ).toBe('TPL-120')
        expect(error('{{ secrets.TOKEN }}', card)).toBe('TPL-120')
        expect(error('{{ secrets.TOKEN | lower }}', header)).toBe('TPL-104')
        expect(error('{{ secrets.A.B }}', header)).toBe('TPL-102')
    })
})

describe('review regressions', () => {
    const url: RenderOptions = { context: 'executor.config', target: 'url' }
    const withInput = (x: unknown) => ({ ...activation, inputs: { x } })

    it.each(['//evil.example/{{ inputs.x }}', '/\\evil.example/{{ inputs.x }}', '/a\\b'])(
        'refuses %s as a URL path',
        (source) => {
            expect(render(source, withInput('y'), url).error?.code).toBe('TPL-131')
        }
    )

    it('refuses a path that renders to another host or a dot segment', () => {
        expect(render('/{{ inputs.x }}/evil.example', withInput(''), url).error?.code).toBe('TPL-131')
        expect(render('/a/{{ inputs.x }}/b', withInput('..'), url).error?.code).toBe('TPL-131')
        expect(render('/a/{{ inputs.x }}', withInput('.'), url).error?.code).toBe('TPL-131')
        expect(render('/a/../b', withInput(''), url).error?.code).toBe('TPL-131')
        expect(render('/a/{{ inputs.x }}?q=1', withInput('%2e%2e'), url).value).toBe('/a/%252e%252e?q=1')
        expect(render('/a/{{ inputs.x }}', withInput('v..1'), url).value).toBe('/a/v..1')
    })

    it('reads date strings only with an explicit offset', () => {
        expect(render('{{ inputs.x | date }}', withInput('2026-03-08 06:59:30'), display).error?.code).toBe(
            'TPL-133'
        )
        expect(render('{{ inputs.x | date }}', withInput('2026-03-08T06:59:30'), display).error?.code).toBe(
            'TPL-133'
        )
        expect(
            render('{{ inputs.x | date("time", "UTC") }}', withInput('2026-03-08T06:59:30+07:00'), display)
                .value
        ).toBe('23:59')
        expect(render('{{ inputs.x | date }}', withInput('2026-03-08'), display).value).toBe(
            '2026-03-08T00:00:00Z'
        )
    })

    it('parses timestamps for other packages by the same rule', () => {
        expect(parseTimestamp('2026-03-08T06:59:30+07:00')?.toISOString()).toBe('2026-03-07T23:59:30.000Z')
        expect(parseTimestamp('2026-03-08')?.toISOString()).toBe('2026-03-08T00:00:00.000Z')
        expect(parseTimestamp('2026-03-08 06:59')).toBeUndefined()
        expect(parseTimestamp('9999-99-99T99:99Z')).toBeUndefined()
    })

    it('renders Map values like objects', () => {
        const fields = new Map<string, unknown>([
            ['b', 1],
            ['a', new Map([['name', 'Ann']])]
        ])
        const at = { ...activation, inputs: { x: fields, list: [new Map([['name', 'Bob']])] } }
        expect(render('{{ inputs.x }}', at, display).value).toBe('{"a":{"name":"Ann"},"b":1}')
        expect(render('{{ inputs.x }}', at, mapping).value).toEqual({ b: 1, a: { name: 'Ann' } })
        expect(render('{{ inputs.list | join }}', at, display).value).toBe('Bob')
        expect(
            render({ v: '{{ inputs.x.a.name }}' }, at, { context: 'mapping', target: 'inputs' }).value
        ).toEqual({ v: 'Ann' })
    })

    it('refuses a negative truncate length', () => {
        expect(render('{{ release.tag | truncate(-2) }}', activation, display).error?.code).toBe('TPL-104')
    })
})
