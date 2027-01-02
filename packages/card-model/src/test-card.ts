// SPDX-License-Identifier: Apache-2.0
// The card of "Send a test card": it shows a channel gets cards. It holds no release value, no builder's
// text and no button, only a link to Grant.

import { strings } from './i18n.ts'
import { chatPlainText } from './platforms/google-chat.ts'
import { plain, sanitizeValue } from './text.ts'
import type { CardDocument, Locale } from './types.ts'

export interface TestCardInput {
    /** Of this card alone. */
    cardKey: string
    locale: Locale
    /** An IANA time zone; UTC without one. */
    timezone?: string | undefined
    /** Called by its name, or by its slug where the name has nothing that is seen. */
    project: { name: string; slug: string }
    channel: { name?: string | undefined; id: string }
    /** Who pressed, when Grant has a name for them. */
    sentBy: string | null | undefined
    sentAt: Date
    grantUrl: string
}

export function testCard(input: TestCardInput): CardDocument {
    const { locale, sentAt, grantUrl } = input
    const { testCard: text, openInGrant, unknownPerson } = strings(locale)
    const zone = input.timezone ?? 'UTC'
    const at = new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: zone,
        calendar: 'gregory',
        numberingSystem: 'latn'
    }).format(sentAt)
    // Names are what people wrote: one line, nothing in it that a chat reads as a mention or a link, and
    // the next one where nothing of it is left to see.
    const named = (...names: (string | null | undefined)[]) => {
        const seen = names.map((name) =>
            sanitizeValue(name ?? '')
                .replace(/\s+/g, ' ')
                .trim()
        )

        return chatPlainText(seen.find(Boolean) ?? '')
    }
    const project = named(input.project.name, input.project.slug)
    const channel = named(input.channel.name, input.channel.id)
    const facts = [
        [text.project, project],
        [text.channel, channel],
        [text.sentBy, named(input.sentBy, unknownPerson)],
        [text.sentAt, `${at} (${zone})`]
    ] as const

    return {
        cardKey: input.cardKey,
        // A card document names the event and revision it is of; this one is of neither, and no renderer
        // reads them.
        event: 'release.ready',
        rev: 0,
        locale,
        grantUrl,
        blocks: [
            { type: 'header', title: text.title },
            { type: 'facts', items: facts.map(([label, value]) => ({ label, value, mono: false })) },
            { type: 'context', text: plain(text.nothing) },
            { type: 'links', items: [{ label: openInGrant, url: grantUrl }] }
        ],
        fallbackText: `${text.title} · ${project} · ${channel}`,
        warnings: []
    }
}
