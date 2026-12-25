// SPDX-License-Identifier: Apache-2.0
// One golden set, run in Node and in workerd: results must be identical (.plan/07 §14).
import { compileCel, evaluateCel, render } from '../src/index.ts'

const activation = () => ({
    release: {
        tag: 'v1.4.0-rc.1',
        authors: [{ name: 'Ann' }, { name: 'Bob' }],
        changedPaths: ['apps/api/src/main.ts'],
        note: 'แก้ไขหน้าล็อกอิน 👨‍👩‍👧‍👦 done',
        fields: { b: 2, a: [1, 2.5, null] }
    },
    project: { slug: 'acme-app', timezone: 'Asia/Bangkok' },
    environment: { key: 'production' },
    inputs: { percentage: 25, ref: '../x?y#z' },
    run: { startedAt: new Date('2026-03-08T06:59:30Z') },
    now: new Date('2026-03-08T06:59:30Z')
})

const CEL = [
    'semverSatisfies(release.tag, ">=1.4.0-rc.0 <2.0.0") && semverCompare(release.tag, "1.4.0") < 0',
    'release.tag.matches("^v[0-9]+\\\\.[0-9]+") && pathsChanged("apps/**")',
    'timeOfDay(now, "America/New_York") + "|" + timeOfDay(now, project.timezone) == "01:59|13:59"',
    'release.authors.map(a, a.name).exists(n, n.glob("A*"))',
    '"a-b".replace("-", "+") == "a+b" && "x".size() == 1',
    // A `uint` is a class of the library's, whose name a bundler may change.
    '{"1": "a"}[1u] == "a"',
    'release.missing == 1'
]

const TEMPLATES: [string, 'body-json' | 'text' | 'url' | 'inputs'][] = [
    ['{{ release.fields }}', 'body-json'],
    ['{{ release.fields | json }} {{ inputs.percentage }}', 'text'],
    ['{{ release.note | truncate(12) }}', 'text'],
    ['{{ run.startedAt | date("YYYY-MM-DD HH:mm:ss Z", "America/New_York") }}', 'text'],
    ['{{ run.startedAt | date("datetime", "Asia/Bangkok") }} {{ run.startedAt }}', 'text'],
    ['/deploy/{{ inputs.ref }}', 'url'],
    ['{{ release.authors | join(" & ") | upper }}', 'inputs']
]

export function golden(): unknown[] {
    const values = activation()
    const cel = CEL.map((source) => {
        const { program, issues } = compileCel(source, 'rule.when')
        if (!program) {
            return { source, issues }
        }
        const { value, error } = evaluateCel(program, values)
        return { source, value, error }
    })
    const templates = TEMPLATES.map(([source, target]) => ({
        source,
        ...render(source, values, { context: 'executor.config', target, timezone: 'UTC' })
    }))
    return JSON.parse(JSON.stringify([...cel, ...templates]))
}
