// SPDX-License-Identifier: Apache-2.0
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'
import { configOf } from './run-card.fixtures.ts'

/** What publishing says of nulls in one condition: a rule's, a form input's or a route's. */
function messages(of: { rule?: string; asked?: string; route?: string; scheme?: 'none' }) {
    const { rule, asked, route, scheme } = of
    const config = configOf((document) => {
        if (scheme) document.releaseTypes[0].version = { scheme }
        document.actions[0].inputs.push(
            { key: 'region', label: 'Region', type: 'text', required: true },
            { key: 'note', label: 'Note', type: 'text', ...(asked && { visibleWhen: asked }) }
        )
        if (rule) {
            // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
            const gate = { when: rule, then: { disable: ['ship'] }, reason: 'No.' }
            document.rules = [{ id: 'gate', name: 'Gate', ...gate }]
        }
        if (route) document.routing = [{ id: 'all', when: route, channels: ['releases'] }]
    })
    const { errors, warnings } = checkConfig(config, {
        connections: new Map(),
        guardrails: DEFAULT_GUARDRAILS
    })

    const found = [...errors, ...warnings].filter(({ code }) => code === 'EXP-121')
    // All of them are named, and told nothing their English does not say.
    expect(found.flatMap(untold)).toEqual([])

    return found.map(({ message }) => message)
}

describe('a value that may be null, given straight to what fails on one', () => {
    // `||` takes the null of `changesTruncated` however its other side was guarded.
    it.each([
        'release.changes != null && size(release.changes) > 50 || release.changesTruncated',
        'release.changes != null && release.changes.exists(c, c.pr == 1) || !release.changesTruncated',
        'release.tag == "a" || release.changes != null && release.tag == "b" || release.changesTruncated'
    ])('is said of %s, whose check is beside what it guards', (rule) => {
        const said = messages({ rule })

        expect(said).toHaveLength(1)
        expect(said[0]).toContain('`release.changesTruncated` may be null here')
        expect(said[0]).toContain('`release.changes != null && (… || release.changesTruncated)`')
    })

    it.each([
        'release.changes != null && (size(release.changes) > 50 || release.changesTruncated)',
        'release.changes == null || size(release.changes) > 50 || release.changesTruncated',
        'release.changesTruncated == null || release.changes != null || release.changesTruncated',
        'release.changes != null && release.changesTruncated'
    ])('is not said of %s', (rule) => {
        expect(messages({ rule })).toEqual([])
    })

    it.each([
        ['release.changes[0].message.startsWith("x")', 'release.changes', 'release.changes != null'],
        ['release.changes[0].sha == "x"', 'release.changes', 'release.changes != null'],
        [
            'size(release.changes) > 0 && release.changes[0].sha == "x"',
            'release.changes',
            'release.changes != null'
        ],
        [
            'release.changes[0].pr > 1',
            'release.changes[0].pr',
            'release.changes != null && release.changes[0].pr != null'
        ],
        [
            'release.authors[0].login.startsWith("a")',
            'release.authors[0].login',
            'release.authors != null && release.authors[0].login != null'
        ]
    ])('starts the guard of %s with its list', (rule, named, guard) => {
        const said = messages({ rule })

        expect(said).toHaveLength(1)
        expect(said[0]).toContain(`\`${named}\``)
        expect(said[0]).toContain(`Guard it with \`${guard}\`.`)
    })

    it('is a warning that names the guard', () => {
        expect(messages({ rule: 'release.url.startsWith("x")' })).toEqual([
            '`release.url` may be null here, and `startsWith` fails when it is null, so this condition may fail, and then the rule fails closed: `ship` is disabled. Guard it with `release.url != null`.'
        ])
    })

    it.each<Parameters<typeof messages>[0]>([
        { rule: 'environment.freezeReason.contains("x")' },
        { rule: 'release.version.major > 1', scheme: 'none' },
        { asked: 'actor.email.endsWith("@acme.test")' },
        { asked: 'inputs.ticket.startsWith("x")' },
        { route: 'event.release.commit.message.contains("x")' },
        { route: 'event.run.durationSeconds > 240' },
        { rule: 'size(release.authors) > 0' },
        { rule: 'size(release.changes) > 50' },
        { asked: 'release.changes.exists(c, c.message == "x")' },
        { rule: '!release.changesTruncated' },
        { rule: 'release.changesTruncated' },
        { rule: 'release.tag == "a" || release.changesTruncated' },
        { rule: '"x" in release.changes' },
        { rule: 'release.changesTruncated ? true : release.tag == "a"' },
        { rule: 'release.changes[0].message == "x"' },
        { rule: 'release.authors[0].login == "a"' }
    ])('is said of %o', (change) => {
        expect(messages(change)).toHaveLength(1)
    })

    it.each<Parameters<typeof messages>[0]>([
        // Something may be the guard.
        { rule: 'release.url != null && release.url.startsWith("x")' },
        { rule: 'has(release.url) && release.url.startsWith("x")' },
        { rule: 'environment.frozen && environment.freezeReason.contains("x")' },
        { rule: 'release.type == "web" && release.version.major > 1', scheme: 'none' },
        { rule: 'release.commit.sha != null && release.commit.shortSha.startsWith("x")' },
        { route: 'event.status == "succeeded" && event.run.durationSeconds > 240' },
        { route: 'event.type == "run.finished" && event.run.number > 1 || event.release.tag == "x"' },
        { route: 'event.run != null && event.environment.name.startsWith("x") || event.release.tag == "x"' },
        // Not plain: it may not be looked at, or what stands beside it may settle the answer.
        { rule: 'release.tag == "a" ? release.url.startsWith("x") : false' },
        { route: 'event.release.commit.message != null && event.release.url.startsWith("x")' },
        // Never null here.
        { rule: 'release.version.major > 1' },
        { asked: 'inputs.region.startsWith("x")' },
        // A release event has none of these, and only passes the route over.
        { route: 'event.environment.name.startsWith("x")' },
        { route: 'event.actor.email.endsWith("@acme.test")' },
        { rule: 'release.authors != null && size(release.authors) > 0' },
        { rule: 'release.changes == null || size(release.changes) > 50' },
        { rule: 'release.changes != null && (size(release.changes) > 50 || release.changesTruncated)' },
        { rule: 'release.changes == null || release.changes[0].message == "x"' },
        { rule: 'release.changes != null && (release.changesTruncated ? true : release.tag == "a")' },
        // An event's lists are never null.
        { route: 'size(event.release.authors) > 0' },
        { route: 'event.release.changesTruncated && event.release.url.startsWith("x")' }
    ])('is not said of %o', (change) => {
        expect(messages(change)).toEqual([])
    })

    it('guards what stands over the name too, where a release event can still make the route true', () => {
        const or = ' || event.release.tag == "none"'
        const guard = (route: string) => messages({ route }).map((each) => each.split('Guard it with ')[1])

        expect(guard(`event.run.durationSeconds > 240${or}`)).toEqual([
            '`event.run != null && event.run.durationSeconds != null`.'
        ])
        expect(guard(`event.environment.name.startsWith("x")${or}`)).toEqual(['`event.environment != null`.'])
        expect(guard('event.run.durationSeconds > 240')).toEqual(['`event.run.durationSeconds != null`.'])
    })
})
