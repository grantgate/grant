// SPDX-License-Identifier: Apache-2.0
// The card of one event as chat shows it: drawn from a made-up release by the renderers the server uses, and
// beside it what was cut or left out to make it fit (.plan/08 §12).

import { type CardIssue, renderGoogleChat } from '@grantgate/card-model'
import { WarnIcon } from '@grantgate/ui'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { type Sampled, sampleCard, sampleLocale, sampleRunPlace } from '../card-sample.ts'
import { ChatCard } from './card-chat.tsx'

type Props = Omit<Sampled, 'baseUrl' | 'now'>

/** What a platform makes of the sample's card, or undefined where nothing can be drawn of what is written. */
function drawn(sampled: Sampled) {
    const card = sampleCard(sampled)

    if (!card) return undefined

    const mode = sampled.channel?.mode === 'webhook' ? 'webhook' : 'app'
    const { message, warnings } = renderGoogleChat(card, { mode, buttonFunction: 'grant' })

    return { message, warnings: [...card.warnings, ...warnings] }
}

export function CardPreview({ document, project, event, card, channel, type }: Props) {
    const { t } = useTranslation('build')
    // One time for as long as the page is open: the times on the card do not move as one reads it.
    const [now] = useState(() => new Date())
    const preview = useMemo(
        () =>
            drawn({
                document,
                project,
                event,
                card,
                channel,
                type,
                baseUrl: window.location.origin,
                now
            }),
        [document, project, event, card, channel, type, now]
    )

    const asking = event === 'run.awaiting_approval'
    const run = event.startsWith('run.') ? sampleRunPlace(document, type, asking) : undefined
    const noRun = run !== undefined && !run.action
    const noApproval = asking && !noRun && run?.approvals === 0

    return (
        <div className="space-y-4">
            <p className="soft">
                {t(sampleLocale(channel) === 'th' ? 'cards.inThai' : 'cards.inEnglish')}{' '}
                {/* A run that cannot happen is not said to fit the project. */}
                {!noRun && t(event.startsWith('run.') ? 'cards.madeUpRun' : 'cards.madeUp')}
            </p>
            {(noRun || noApproval) && (
                <p className="fault fault--care">
                    <WarnIcon />
                    <span>
                        {t(
                            noRun
                                ? 'cards.noRun'
                                : run?.hours
                                  ? 'cards.noApprovalButHours'
                                  : 'cards.noApprovalAsked'
                        )}
                    </span>
                </p>
            )}
            {!preview ? (
                <p className="fault fault--care">
                    <WarnIcon />
                    <span>{t('cards.undrawable')}</span>
                </p>
            ) : (
                <>
                    <ChatCard message={preview.message} />
                    <Cut warnings={preview.warnings} />
                </>
            )}
            {channel?.mode === 'webhook' ? (
                <p className="soft small">{t('cards.webhook')}</p>
            ) : (
                (event === 'release.ready' || event === 'run.finished') && (
                    <p className="soft small">{t('cards.buttonsVary')}</p>
                )
            )}
            {/* A webhook's card says what the rules recommend like any other. */}
            {(event === 'release.ready' || event === 'run.finished') && (
                <p className="soft small">{t('cards.noRecommendations')}</p>
            )}
        </div>
    )
}

/** What the renderers say they cut or left out, each once, in their words. */
function Cut({ warnings }: { warnings: CardIssue[] }) {
    const said = [...new Set(warnings.map((warning) => warning.message))]

    return said.map((message) => (
        <p key={message} className="fault fault--care">
            <WarnIcon />
            <span lang="en">{message}</span>
        </p>
    ))
}
