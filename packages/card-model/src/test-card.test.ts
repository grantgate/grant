// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { renderGoogleChat } from './platforms/google-chat.ts'
import { testCard } from './test-card.ts'

const input = {
    cardKey: 'test:1',
    locale: 'en' as const,
    project: { name: 'Web', slug: 'web' },
    channel: { id: 'releases' },
    sentBy: 'Ann',
    sentAt: new Date('2026-12-20T10:00:00Z'),
    grantUrl: 'https://grant.example.com/p'
}
const values = (card: ReturnType<typeof testCard>) =>
    card.blocks.flatMap((block) => (block.type === 'facts' ? block.items.map((item) => item.value) : []))

describe('the test card', () => {
    it('says who sent it and when, in UTC where no zone is given, with a link and no button', () => {
        const card = testCard(input)

        expect(values(card)).toEqual(['Web', 'releases', 'Ann', 'Dec 20, 2026, 10:00 AM (UTC)'])
        expect(card.blocks.map((block) => block.type)).toEqual(['header', 'facts', 'context', 'links'])
        expect(
            JSON.stringify(
                renderGoogleChat(card, { mode: 'app', buttonFunction: 'https://grant.example.com/h' }).message
            )
        ).toContain(input.grantUrl)
    })

    it('is Thai with the calendar every other card has', () => {
        const card = testCard({ ...input, locale: 'th', timezone: 'Asia/Bangkok', sentBy: null })

        expect(values(card).slice(2)).toEqual([
            'ไม่ทราบชื่อผู้ใช้',
            expect.stringMatching(/2026.*17:00.*\(Asia\/Bangkok\)$/)
        ])
    })

    it('says the next name where nothing of one is to be seen', () => {
        const unseen = '\u200B \u2060'
        const card = testCard({
            ...input,
            project: { name: unseen, slug: 'web' },
            channel: { name: unseen, id: 'releases' },
            sentBy: unseen
        })

        expect(values(card).slice(0, 3)).toEqual(['web', 'releases', 'Unknown user'])
        expect(card.fallbackText).toBe('Test card · web · releases')
    })

    it('keeps a name on one line and makes no link or mention of it', () => {
        const project = { name: ' <users/all>\n\u202Ewww.evil.example ', slug: 'web' }
        const card = testCard({ ...input, project })
        const [shown] = values(card)

        expect(shown).toBe('<\u200Busers/all> www.\u200Bevil.\u200Bexample')
    })
})
