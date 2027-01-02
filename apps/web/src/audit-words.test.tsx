// SPDX-License-Identifier: Apache-2.0
// Every action the audit log records has one whole sentence and one filter label, in both languages.
import { AUDIT_ACTIONS } from '@grantgate/config-model'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import en from '../locales/en/audit.json'
import th from '../locales/th/audit.json'
import { ROLES } from './action-sentence.ts'
import type { AuditItem } from './api.ts'
import {
    AUDIT_ACTION_LABELS,
    AUDIT_GROUPS,
    AUDIT_SENTENCE_KEYS,
    AuditSentence,
    actionLabelKey,
    actorText,
    isOrgRole,
    orgRoleNode,
    roleWord,
    sentenceKeyFor,
    sentenceKeyOf,
    subjectName
} from './audit-words.tsx'
import { i18n } from './i18n.ts'

const at = (messages: unknown, key: string): unknown =>
    key.split('.').reduce<unknown>((value, part) => {
        return value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined
    }, messages)

describe('the sentences of the audit catalogue', () => {
    it('walks every action of AUDIT_ACTIONS, once in the groups, with a sentence and a label in both languages', () => {
        const grouped = AUDIT_GROUPS.flatMap((group) => group.actions)

        expect([...grouped].sort()).toEqual([...AUDIT_ACTIONS].sort())
        expect(new Set(grouped).size).toBe(AUDIT_ACTIONS.length)
        expect(new Set(Object.values(AUDIT_SENTENCE_KEYS)).size).toBe(AUDIT_ACTIONS.length)
        expect(new Set(Object.values(AUDIT_ACTION_LABELS)).size).toBe(AUDIT_ACTIONS.length)

        for (const action of AUDIT_ACTIONS) {
            const sentenceKey = AUDIT_SENTENCE_KEYS[action]
            const labelKey = AUDIT_ACTION_LABELS[action]
            const english = at(en, sentenceKey)
            const thai = at(th, sentenceKey)

            expect(sentenceKeyOf(action), action).toBe(sentenceKey)
            expect(actionLabelKey(action), action).toBe(labelKey)
            expect(english, `${action} en`).toBeTypeOf('string')
            expect(thai, `${action} th`).toBeTypeOf('string')
            expect(english, `${action} en actor`).toContain('{actor}')
            expect(thai, `${action} th actor`).toContain('{actor}')
            expect(String(english), `${action} en punctuation`).not.toMatch(/[,.]/)
            expect(String(thai), `${action} th punctuation`).not.toMatch(/[,.]/)
            expect(at(en, labelKey), `${action} label en`).toBeTypeOf('string')
            expect(at(th, labelKey), `${action} label th`).toBeTypeOf('string')
        }
    })

    it('names a secret by the name its entry kept, as no name is looked up for it', () => {
        const t = i18n.getFixedT(null, 'audit')
        const item: AuditItem = {
            id: 'a-1',
            at: '2026-12-20T09:00:00.000Z',
            action: 'secret.deleted',
            actor: { type: 'user', id: 'u-sam', name: 'Sam' },
            subject: { type: 'secret', id: 's-1' },
            project: null,
            payload: { name: 'API_TOKEN', connectionId: 'c-1', version: 1, fingerprint: '0badcafe' }
        }
        const said = (payload: AuditItem['payload']) =>
            renderToStaticMarkup(<>{subjectName({ ...item, payload }, t)}</>)

        expect(said(item.payload)).toBe('the secret API_TOKEN')
        expect(said({})).toBe('a secret')
    })

    it.each([
        ['sent', 'the card was sent'],
        ['failed', 'the card was not sent'],
        ['unknown', 'not known whether the card arrived'],
        [undefined, 'not known whether the card arrived']
    ])('says of a test card what became of it: %s', (outcome, words) => {
        const item: AuditItem = {
            id: 'a-1',
            at: '2026-12-20T09:00:00.000Z',
            action: 'channel.tested',
            actor: { type: 'user', id: 'u-sam', name: 'Sam' },
            subject: { type: 'channel', id: 'releases' },
            project: null,
            payload: outcome === undefined ? {} : { outcome }
        }

        const sentence = renderToStaticMarkup(<AuditSentence item={item} />)

        expect(sentence).toContain(`tested channel releases: ${words}`)
    })

    it('has no sentence for an action outside the catalogue', () => {
        expect(sentenceKeyOf('run.exploded')).toBeUndefined()
    })

    it('says a run token and an agent without a name', () => {
        const t = i18n.getFixedT(null, 'audit')

        expect(actorText({ type: 'run_token', id: 'rt-1', name: null }, t)).toBe('a run token')
        expect(actorText({ type: 'agent', id: 'ag-1', name: null }, t)).toBe('an agent')
    })

    it('tells a member who left from one removed by another', () => {
        const item: AuditItem = {
            id: 'a-1',
            at: '2026-12-20T09:00:00.000Z',
            action: 'org.member.removed',
            actor: { type: 'user', id: 'u-sam', name: 'Sam' },
            subject: { type: 'user', id: 'u-sam', name: 'Sam' },
            project: null,
            payload: { role: 'member' }
        }

        expect(sentenceKeyFor(item)).toBe('sentence.memberLeft')
        expect(sentenceKeyFor({ ...item, actor: { type: 'user', id: 'u-alex', name: 'Alex' } })).toBe(
            'sentence.memberRemoved'
        )
        expect(at(en, 'sentence.memberLeft')).toBeTypeOf('string')
        expect(at(th, 'sentence.memberLeft')).toBeTypeOf('string')
        expect(at(en, 'sentence.memberRemoved')).toContain('{subject}')
        expect(at(th, 'sentence.memberRemoved')).toContain('{subject}')
    })

    it('names the old and new organization role of a member', () => {
        expect(at(en, 'sentence.memberRoleChanged')).toContain('{before}')
        expect(at(en, 'sentence.memberRoleChanged')).toContain('{after}')
        expect(at(th, 'sentence.memberRoleChanged')).toContain('{before}')
        expect(at(th, 'sentence.memberRoleChanged')).toContain('{after}')
    })

    it('says each name of a stored organization role', () => {
        const t = i18n.getFixedT(null, 'audit')
        const said = (role: unknown) => renderToStaticMarkup(<>{orgRoleNode(role, t)}</>)

        expect(said('admin,owner')).toBe('Admin and Owner')
        expect(said(['admin', 'owner'])).toBe('Admin and Owner')
        expect(said('member')).toBe('Member')
        expect(said('')).toBe('none')
    })

    it('shares the builder’s project role words', () => {
        for (const [role, word] of Object.entries(ROLES)) expect(roleWord(role)).toBe(word)
        // A name every object has is no role of the table.
        expect(roleWord('constructor')).toBe('constructor')
        expect(isOrgRole('constructor')).toBe(false)
    })

    it('takes a role word added to the builder’s table, rather than a copy of it', () => {
        const roles = ROLES as Record<string, string>
        roles.test_only = 'Test only'
        try {
            expect(roleWord('test_only')).toBe('Test only')
        } finally {
            delete roles.test_only
        }
    })

    it('takes every role away in a sentence of its own', () => {
        const item: AuditItem = {
            id: 'a-1',
            at: '2026-12-20T09:00:00.000Z',
            action: 'project.role.changed',
            actor: { type: 'user', id: 'u-alex', name: 'Alex' },
            subject: { type: 'user', id: 'u-sam', name: 'Sam' },
            project: { id: 'p-1', slug: 'web', name: 'Web' },
            payload: { before: ['viewer'], after: [] }
        }

        expect(sentenceKeyFor(item)).toBe('sentence.roleCleared')
        expect(sentenceKeyFor({ ...item, payload: { after: ['builder'] } })).toBe('sentence.roleChanged')
        expect(at(en, 'sentence.roleCleared')).toBeTypeOf('string')
        expect(at(th, 'sentence.roleCleared')).toBeTypeOf('string')
    })
})
