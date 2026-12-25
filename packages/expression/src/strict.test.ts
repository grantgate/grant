// SPDX-License-Identifier: Apache-2.0
// Where the library answered what CEL refuses, so that a guard passed (strict.ts). Every refusal here is an
// error of the expression, which a guard treats as a refusal.
import { Environment } from '@marcbachmann/cel-js'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { compileCel, evaluateCel, evaluateCondition } from './cel.ts'
import type { ContextId } from './contexts.ts'
import { LITERALS } from './strict.ts'
import { parseTimestamp } from './template.ts'

const activation = () => ({
    release: {
        empty: '',
        unit: 'h',
        day: '2026-02-30T00:00:00Z',
        week: '7d',
        long: '99999999999999h',
        risk: 3n,
        ratio: 1.5,
        note: 'text',
        on: true,
        list: ['a'],
        nothing: null,
        fields: { present: 'x', nothing: null, nested: { deep: 1n } },
        createdAt: new Date('2026-12-31T23:30:00.250Z'),
        map: new Map([['key', 'value']])
    },
    now: new Date('2027-01-01T00:00:00Z')
})

function run(source: string, context: ContextId = 'input.default') {
    const { program, issues } = compileCel(source, context)

    if (!program) {
        return { code: issues[0]?.code, message: issues[0]?.message }
    }

    const { value, error } = evaluateCel(program, activation())

    return error ? { code: error.code, message: error.message } : { value }
}

const published = (source: string) => compileCel(source, 'input.default').issues

afterEach(() => {
    vi.unstubAllEnvs()
})

describe('conversions', () => {
    it.each([
        ['int("42") + int("-7") + int("+1")', 36],
        ['int(1.9) + int(-1.9)', 0],
        ['int(release.risk) + int(release.ratio)', 4],
        ['double("1.5") + double("2e3") + double(release.risk)', 2004.5],
        ['double("-Infinity") < 0.0 && double(".5") == 0.5', true],
        ['timestamp("2024-02-29T23:59:59.999Z") > timestamp("2024-02-29t07:00:00z")', true],
        ['timestamp("2026-01-01T07:00:00+07:00") == timestamp("2026-01-01 00:00:00Z")', true],
        ['int(timestamp(60).getSeconds()) == 0', true],
        ['duration("1h30m") == duration("90m") && duration("-1.5h") < duration(".5s")', true],
        ['duration("1.h") == duration("60m")', true],
        ['uint("42") == 42u && uint(1.9) == 1u && uint(release.risk) == 3u && uint(3u) == 3u', true],
        ['double(uint(release.risk)) + double(5u) == 8.0', true],
        // The library reads no more than 20 characters of a number, and 30 of a time.
        ['int("-0000000000000000000000042") == -42 && uint("000000000000000000000042") == 42u', true],
        ['uint("18446744073709551615") > 0u && int("-9223372036854775808") < 0', true],
        ['timestamp("2026-01-01T00:00:00.123456+07:00") == timestamp("2026-01-01T00:00:00.123+07:00")', true]
    ])('%s is %s', (source, value) => {
        expect(run(source)).toEqual({ value })
    })

    it.each([
        'int("")',
        'int("0b1")',
        'int("0o7")',
        'int("1.5")',
        'double("")',
        'double("0b11")',
        'timestamp("2026-02-30T00:00:00Z")',
        'timestamp("2025-02-29T00:00:00Z")',
        'timestamp("2026-04-31T12:00:00+07:00")',
        'timestamp("2026-01-01T24:00:00Z")',
        'timestamp("2026-01-01T00:00:00")',
        'timestamp("2026-01-01")',
        'duration("h")',
        'duration("m")',
        'duration("-h")',
        'duration("1hh")',
        'duration("")',
        'duration("1w")',
        'uint("")',
        'uint("0b11")',
        'uint("-1")',
        'uint("-0")',
        'uint("+5")',
        'uint("1.5")',
        'double("-nan")',
        'timestamp("0000-01-01T00:00:00Z")',
        'timestamp("0001-01-01T00:00:00+07:00")',
        'timestamp("9999-12-31T23:59:59-07:00")'
    ])('%s is refused when it is published', (source) => {
        expect(published(source)).toEqual([expect.objectContaining({ code: 'EXP-121' })])
    })

    it.each(['int("9223372036854775808")', 'int("-9223372036854775809")', 'uint("18446744073709551616")'])(
        '%s is out of range when it is published',
        (source) => {
            expect(published(source)).toEqual([expect.objectContaining({ code: 'EXP-206' })])
        }
    )

    it.each([
        ['int(release.empty) < 3', 'int()'],
        ['uint(release.empty) < 3u', 'uint()'],
        ['double(release.empty) < 3.0', 'double()'],
        ['timestamp(release.day) < now', 'timestamp()'],
        ['now - release.createdAt > duration(release.unit)', 'duration()'],
        ['now - release.createdAt > duration(release.week)', 'duration()']
    ])('%s is an error where the value cannot be read, without repeating it', (source, said) => {
        const { code, message } = run(source, 'rule.when') as { code: string; message: string }

        expect(code).toBe('EXP-200')
        expect(message).toContain(said)
        expect(message).not.toMatch(/2026-02-30|7d/)
        expect(() => evaluateCondition(source, activation())).toThrowError(
            expect.objectContaining({ code: 'EXP-200' })
        )
    })

    it.each([
        ['7d', '168h'],
        ['1d12h', '24h12h'],
        ['1.5d', '36h']
    ])('says how to write %s without days', (written, hours) => {
        expect(published(`duration("${written}")`)[0]?.message).toBe(
            `duration() does not take days: write \`${hours}\` for \`${written}\``
        )
    })

    it.each(['2562048h', '-99999999999999h', '9223372037s', '2562047h60m'])(
        'refuses duration("%s"), longer than there is',
        (written) => {
            expect(published(`duration("${written}")`)).toEqual([
                expect.objectContaining({ code: 'EXP-206', message: 'duration() takes at most 2562047h' })
            ])
        }
    )

    it('is an error, not a date nothing compares with, to add too long a duration', () => {
        expect(run('duration("2562047h") > duration("1h")')).toEqual({ value: true })
        expect(run('!(now + duration(release.long) > now)', 'rule.when')).toMatchObject({ code: 'EXP-206' })
    })

    it('refuses a number an int cannot hold', () => {
        expect(run('int(1e19)')).toMatchObject({ code: 'EXP-206' })
        expect(run('int(-1e19)')).toMatchObject({ code: 'EXP-206' })
        // Nor one a double cannot hold, which would be read as infinity.
        expect(published('double("1e400")')).toEqual([expect.objectContaining({ code: 'EXP-206' })])
        expect(run('double("-inf") < double("1e308")')).toEqual({ value: true })
        // CEL refuses a negative uint, where the library cut -0.5 to 0.
        for (const value of ['-0.5', 'release.ratio - 2.0', 'double("nan")', '1e20']) {
            expect(run(`uint(${value})`), value).toMatchObject({ code: 'EXP-206' })
        }
        expect(run('uint(release.risk - 4)')).toHaveProperty('code')
    })

    it('keeps the checks of types, in the words they were written in', () => {
        expect(published('int(true)')[0]?.message).toBe("found no matching overload for 'int(bool)'")
        expect(published('duration(1)')[0]?.message).toBe("found no matching overload for 'duration(int)'")
        expect(published('int()')[0]?.message).toBe("found no matching overload for 'int()'")
    })
})

describe('every conversion the library has', () => {
    const NAMES = ['int', 'uint', 'double', 'timestamp', 'duration']
    const TEXT: Record<string, string> = { timestamp: '"2026-01-01T00:00:00Z"', duration: '"1h"' }
    const VALUES: Record<string, string> = { int: '7', uint: '7u', double: '7.5' }
    const overloads = new Environment()
        .getDefinitions()
        .functions.filter(({ name, receiverType }) => !receiverType && NAMES.includes(name))
        .map(({ name, signature }) => [name, /\((.*)\)/.exec(signature)?.[1] as string] as const)

    it.each(overloads)('%s(%s) still runs, of a value of that type or of one not known', (name, type) => {
        const sample = type === 'string' ? (TEXT[name] ?? '"7"') : VALUES[type]

        expect(sample, `no sample of ${type}: a type the library did not take before`).toBeDefined()
        expect(run(`${name}(${sample})`)).toHaveProperty('value')
        expect(run(`${name}(dyn(${sample}))`)).toHaveProperty('value')
    })

    const zone = '([Zz]|[+-](00|07|14|23):(00|59))'
    const WRITTEN: Record<string, RegExp> = {
        int: /^[+-]?0{0,30}\d{1,25}$/,
        uint: /^[+-]?0{0,30}\d{1,25}$/,
        double: /^[+-]?(\d{1,30}(\.\d{0,30})?([eE][+-]?\d{1,4})?|\.\d{1,9}|inf|Inf|infinity|nan|NaN)$/,
        timestamp: new RegExp(
            `^(0000|0001|2026|9999)-(01|02|12)-(01|28|29|31)[Tt ](00|23):(00|59):(00|59)(\\.\\d{1,12})?${zone}$`
        ),
        duration: /^[+-]?((\d{1,12}(\.\d{0,20})?|\.\d{1,20})(ns|us|µs|ms|s|m|h)){1,4}$/
    }

    // What passes the check at publish must run, and what the check refuses must not.
    it.each(NAMES)('%s() reads exactly the texts that its check takes', (name) => {
        const [, , check] = LITERALS.find(([of]) => of === name) as (typeof LITERALS)[number]
        const { program } = compileCel(`${name}(release.tag)`, 'input.default')

        fc.assert(
            fc.property(fc.stringMatching(WRITTEN[name] as RegExp), (text) => {
                let taken = true

                try {
                    check(text)
                } catch {
                    taken = false
                }

                const { error } = evaluateCel(program as NonNullable<typeof program>, {
                    release: { tag: text }
                })

                expect(error === undefined, `${text}: ${error?.message}`).toBe(taken)
            }),
            { numRuns: 500 }
        )
    })
})

describe('positions are code points', () => {
    it.each([
        ['"🚀🎉ab".indexOf("a")', 2],
        ['"🚀🎉ab".indexOf("b", 3)', 3],
        ['"🚀🎉ab".lastIndexOf("b")', 3],
        ['"🚀a🚀a".lastIndexOf("a", 2)', 1],
        ['"🚀🎉ab".indexOf("z")', -1],
        ['"🚀🎉ab".substring(1)', '🎉ab'],
        ['"🚀🎉ab".substring(0, 2)', '🚀🎉'],
        ['"🚀🎉ab".substring(4)', ''],
        ['"🚀a".split("")', ['🚀', 'a']],
        ['"🚀,a,b".split(",", 2)', ['🚀', 'a,b']]
    ])('%s is %j', (source, value) => {
        expect(run(source)).toEqual({ value })
    })

    it.each([
        '"🚀".substring(2)',
        '"🚀".substring(-1)',
        '"🚀a".substring(1, 0)',
        '"🚀".indexOf("a", 1)',
        '"🚀".lastIndexOf("a", -1)'
    ])('%s is out of range', (source) => {
        expect(run(source)).toMatchObject({ code: 'EXP-202' })
    })

    it('are what the library counts where no character takes two units', { timeout: 60_000 }, () => {
        const library = new Environment()
        const result = (make: () => unknown) => {
            try {
                const value = make()

                return { value: typeof value === 'bigint' ? Number(value) : value }
            } catch {
                return { failed: true }
            }
        }
        const text = fc.string({ unit: fc.constantFrom('a', 'b', ',', 'é', 'ก'), maxLength: 6 })
        const at = fc.integer({ min: -1, max: 7 })
        const call = fc.oneof(
            fc.tuple(text).map(([b]) => `.indexOf(${JSON.stringify(b)})`),
            fc.tuple(text, at).map(([b, i]) => `.indexOf(${JSON.stringify(b)}, ${i})`),
            fc.tuple(text).map(([b]) => `.lastIndexOf(${JSON.stringify(b)})`),
            fc.tuple(text, at).map(([b, i]) => `.lastIndexOf(${JSON.stringify(b)}, ${i})`),
            at.map((i) => `.substring(${i})`),
            fc.tuple(at, at).map(([i, j]) => `.substring(${i}, ${j})`),
            fc.tuple(text).map(([b]) => `.split(${JSON.stringify(b)})`),
            fc.tuple(text, at).map(([b, i]) => `.split(${JSON.stringify(b)}, ${i})`)
        )

        fc.assert(
            fc.property(text, call, (value, method) => {
                const source = `${JSON.stringify(value)}${method}`
                const ours = run(source)

                expect({ source, ...('value' in ours ? ours : { failed: true }) }).toEqual({
                    source,
                    ...result(() => library.evaluate(source))
                })
            }),
            { seed: 20_261_226, numRuns: 2000 }
        )
    })

    it('changes the case of ASCII letters only', () => {
        expect(run('"Ab-ÀÉ".lowerAscii() + "|" + "Ab-àé".upperAscii()')).toEqual({ value: 'ab-ÀÉ|AB-àé' })
        // Unicode folding turns these into ASCII letters, and a comparison would hold.
        expect(run('"ı".upperAscii() == "I" || "\\u212A".lowerAscii() == "k"')).toEqual({ value: false })
    })
})

describe('clock fields in a time zone', () => {
    const FIELDS = [
        ['getFullYear', 2027],
        ['getMonth', 0],
        ['getDate', 1],
        ['getDayOfMonth', 0],
        ['getDayOfWeek', 5],
        ['getDayOfYear', 0],
        ['getHours', 6],
        ['getMinutes', 30],
        ['getSeconds', 0],
        ['getMilliseconds', 250]
    ] as const

    it.each(['UTC', 'America/New_York', 'Europe/London', 'Australia/Lord_Howe'])(
        'are the same on a host in %s',
        (host) => {
            vi.stubEnv('TZ', host)

            for (const [field, value] of FIELDS) {
                for (const zone of ['Asia/Bangkok', '+07:00']) {
                    expect(run(`release.createdAt.${field}("${zone}")`), field).toEqual({ value })
                }
            }

            // 02:30 in Bangkok falls where New York's clocks skip, and July is summer time in London.
            expect(run('timestamp("2026-03-07T19:30:00Z").getHours("Asia/Bangkok")')).toEqual({ value: 2 })
            expect(run('timestamp("2026-07-01T00:30:00Z").getDayOfYear()')).toEqual({ value: 181 })
        }
    )

    it('leaves the fields of a duration alone', () => {
        expect(run('duration("90m").getHours() == 1 && duration("90m").getMinutes() == 90')).toEqual({
            value: true
        })
    })

    it('refuses a zone that does not exist, when published and when it is read', () => {
        expect(published('now.getHours("Mars/Olympus") > 1')).toEqual([
            expect.objectContaining({ code: 'EXP-404' })
        ])
        expect(run('now.getHours(release.note)')).toMatchObject({ code: 'EXP-404' })
    })
})

describe('what is handed back', () => {
    it('has numbers in a map, not the engine’s own', () => {
        const map = run('{"a": 1}')
        const nested = run('[{"a": {"b": 2}}]')

        expect(JSON.stringify([map, nested])).toBe('[{"value":{"a":1}},{"value":[{"a":{"b":2}}]}]')
    })

    it('reads no date that the calendar does not have', () => {
        expect(parseTimestamp('2026-02-30T00:00:00Z')).toBeUndefined()
        expect(parseTimestamp('2026-02-29')).toBeUndefined()
        expect(parseTimestamp('2024-02-29')?.toISOString()).toBe('2024-02-29T00:00:00.000Z')
    })
})

describe('what CEL reads otherwise', () => {
    const advice = (source: string) => {
        const { program, issues } = compileCel(source, 'rule.when')

        expect(program).toBeDefined()

        return issues.map(({ code, severity, message }) => `${code} ${severity} ${message}`)
    }

    it.each([
        'release.risk == release.risk < 2',
        'true != release.risk in [1]',
        'release.risk == (release.risk) < 2',
        '(release.on) == release.risk >= 2',
        'release.on == release.risk <= 1 == true',
        'release.risk < 2 == release.risk > 1',
        '[1].all(v, true == v > 0)',
        'release.on == (release.risk + 1) * 2 > 3',
        'release.on // ==\n == release.risk < 2',
        'release.on == true == release.risk < 2',
        'release.on != true != release.risk < 2'
    ])('warns that %s is grouped otherwise', (source) => {
        expect(advice(source)).toEqual([expect.stringMatching(/^EXP-124 warning CEL reads `a == b < c`/)])
    })

    it.each([
        'release.on == (release.risk < 2)',
        'release.on == ((release.risk) < 2)',
        'release.on == ((release.risk + 1) * 2 > 3)',
        '(release.on == release.risk) == true',
        'release.risk < 2 == true',
        'release.risk == 2 == true',
        'release.on == true == (release.risk < 2)',
        '(release.on == true) == (release.risk < 2)',
        'release.on != (release.risk < 2) != true'
    ])('says nothing of %s', (source) => {
        expect(advice(source)).toEqual([])
    })

    // The library takes the sum for a duration, whatever the other value is.
    it.each([
        ['duration("1h") + now > release.createdAt', 1],
        ['duration("1h") + release.createdAt > duration("1h")', 1],
        ['duration("1h") + duration("1h") + now > release.createdAt', 1],
        ['now + duration("1h") > release.createdAt', 0],
        ['release.createdAt + duration("1h") > now', 0],
        ['duration("1h") + duration("1h") > duration("1h")', 0]
    ])('warns of the sum in %s %i time(s)', (source, times) => {
        const warning = expect.stringMatching(/^EXP-124 warning A sum that starts with a duration/)

        expect(advice(source)).toEqual(Array(times).fill(warning))
    })
})
