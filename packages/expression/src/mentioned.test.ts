// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { mentionedNames } from './mentioned.ts'

/** Each mention as `a.b`, or `?a.b` where it is only asked about. */
const mentioned = (source: string) =>
    mentionedNames(source, 'routing.when').map(({ path, asked }) => `${asked ? '?' : ''}${path.join('.')}`)

describe('the names a condition mentions', () => {
    it.each<[string, string[]]>([
        ["event.status == 'failed'", ['event.status']],
        ["event['run'].reason.contains('a')", ['event.run.reason']],
        ["[event].exists(e, e.status == 'x')", ['event', 'e', 'e.status']],
        ["event['rel' + 'ease'].tag == 'v1'", ['event']],
        ["event.actor[project.vars.KEY] == 'a'", ['event.actor', 'project.vars.KEY']],
        ['event.run.approvedBy.size() > 1', ['event.run.approvedBy']],
        ['has(event.actor.name)', ['?event.actor.name']],
        ["'id' in event.release", ['?event.release.id']],
        ['project.name in event.release', ['project.name', 'event.release']],
        ['event.actor != null && null == event.run', ['?event.actor', '?event.run']],
        ['dyn(size(event.actor.roles)) == null', ['event.actor.roles']]
    ])('of %s', (source, names) => {
        expect(mentioned(source)).toEqual(names)
    })

    it('lists what stands on a side the other side settles', () => {
        expect(mentioned('true || event.actor.orgRole == "a"')).toEqual(['event.actor.orgRole'])
        expect(mentioned('false && has(event.actor.roles)')).toEqual(['?event.actor.roles'])
        expect(mentioned('1 > 0 ? event.status == "a" : event.type == "b"')).toEqual([
            'event.status',
            'event.type'
        ])
    })

    it('has none of a condition that does not compile', () => {
        expect(mentioned('event.status ==')).toEqual([])
    })

    it('says which mentions only ask whether a name is there, which a null answers too', () => {
        const asked = 'has(event.release.url) || "url" in event.release || event.release.tag == null'

        expect(
            mentionedNames(asked, 'routing.when').map(({ path, present }) => [path.join('.'), present])
        ).toEqual([
            ['event.release.url', true],
            ['event.release.url', true],
            ['event.release.tag', undefined]
        ])
    })
})
