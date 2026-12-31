// SPDX-License-Identifier: Apache-2.0
// The card of one event as chat shows it: drawn from a made-up release by the renderers the server uses, and
// beside it what was cut or left out to make it fit (.plan/08 §12).

import { type CardIssue, renderGoogleChat, renderSlack } from '@grantgate/card-model'
import type { ReleaseStatus } from '@grantgate/config-model'
import { WarnIcon } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { hasButtons } from '../card-facts.ts'
import {
    leftOff,
    releaseFromApi,
    type Sampled,
    sampleCard,
    sampleLocale,
    sampleRunPlace
} from '../card-sample.ts'
import { textOf } from '../environment-facts.ts'
import { kept } from '../said.tsx'
import { ChatCard } from './card-chat.tsx'
import { SlackCard } from './card-slack.tsx'
import { useBuilder } from './configure.tsx'

export const PLATFORMS = { google_chat: 'Google Chat', slack: 'Slack' } as const
export type Platform = keyof typeof PLATFORMS

type Props = Omit<Sampled, 'baseUrl' | 'now' | 'release'> & {
    platform: Platform
    onPlatform: (platform: Platform) => void
    /** The id of the release of the project to draw; undefined for the made-up one. */
    chosen: string | undefined
    onChoose: (id: string | undefined) => void
}

/** What a platform makes of the sample's card, or undefined where nothing can be drawn of what is written. */
function drawn(sampled: Sampled, platform: Platform) {
    const card = sampleCard(sampled)

    if (!card) return undefined

    const mode = sampled.channel?.mode === 'webhook' ? 'webhook' : 'app'
    const rendered =
        platform === 'slack'
            ? renderSlack(card, { mode })
            : renderGoogleChat(card, { mode, buttonFunction: 'grant' })

    return { message: rendered.message, warnings: [...card.warnings, ...rendered.warnings] }
}

export function CardPreview(props: Props) {
    const { document, project, orgId, event, card, channel, type, platform, onPlatform, chosen, onChoose } =
        props
    const { t } = useTranslation('build')
    const name = useId()
    // One time for as long as the page is open: the times on the card do not move as one reads it.
    const [now] = useState(() => new Date())
    const asking = event === 'run.awaiting_approval'
    const run = event.startsWith('run.') ? sampleRunPlace(document, type, asking) : undefined
    const real = useReleases(event, type, chosen, run?.status)
    const release = real.release
    const preview = useMemo(
        () =>
            drawn(
                {
                    document,
                    project,
                    orgId,
                    event,
                    card,
                    channel,
                    type,
                    baseUrl: window.location.origin,
                    now,
                    release
                },
                platform
            ),
        [document, project, orgId, event, card, channel, type, now, release, platform]
    )

    const noRun = run !== undefined && !run.action
    const noApproval = asking && !noRun && run?.approvals === 0

    return (
        <div className="space-y-4">
            <fieldset>
                <legend className="sr-only">{t('cards.platform')}</legend>
                <div className="seg">
                    {(Object.keys(PLATFORMS) as Platform[]).map((each) => (
                        <label key={each}>
                            <input
                                type="radio"
                                name={name}
                                checked={platform === each}
                                onChange={() => onPlatform(each)}
                            />
                            {PLATFORMS[each]}
                        </label>
                    ))}
                </div>
            </fieldset>
            {platform === 'slack' && (
                <p className="fault fault--care">
                    <WarnIcon />
                    <span>{t('cards.slackNotYet')}</span>
                </p>
            )}
            {real.offered.length > 0 && (
                <label className="pick">
                    <span className="text-ink-soft">{t('cards.sample')}</span>
                    <select
                        value={real.id ?? ''}
                        onChange={(each) => onChoose(each.target.value || undefined)}
                    >
                        <option value="">{t('cards.sampleMade')}</option>
                        {real.offered.map((each) => (
                            <option key={each.id} value={each.id}>
                                {each.tag}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            {real.failed && (
                <p className="fault fault--care" role="status">
                    <WarnIcon />
                    <span>{t('cards.releasesUnread')}</span>
                </p>
            )}
            <p className="soft">
                {t(sampleLocale(channel) === 'th' ? 'cards.inThai' : 'cards.inEnglish')}{' '}
                {/* A run that cannot happen is not said to fit the project. */}
                {!(noRun && !release) &&
                    t(FROM[release ? 'real' : 'made'][event.startsWith('run.') ? 'run' : 'release'])}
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
                    {'cardsV2' in preview.message ? (
                        <ChatCard message={preview.message} />
                    ) : (
                        <SlackCard message={preview.message} />
                    )}
                    <Cut warnings={preview.warnings} />
                    {leftOff(document, card, event) && (
                        <p className="fault fault--care">
                            <WarnIcon />
                            <span>{t('cards.buttonLeftOff')}</span>
                        </p>
                    )}
                </>
            )}
            {event === 'run.awaiting_approval' ? (
                <p className="soft small">{t('cards.decisionLinks')}</p>
            ) : channel?.mode === 'webhook' ? (
                <p className="soft small">{t('cards.webhook')}</p>
            ) : (
                hasButtons(event) && <p className="soft small">{t('cards.buttonsVary')}</p>
            )}
            {/* A webhook's card says what the rules recommend like any other. */}
            {hasButtons(event) && <p className="soft small">{t('cards.noRecommendations')}</p>}
        </div>
    )
}

/** Where what is on the card comes from, by the release and by what happened to it. */
const FROM = {
    made: { release: 'cards.madeUp', run: 'cards.madeUpRun' },
    real: { release: 'cards.real', run: 'cards.realRun' }
} as const

/** The newest releases of the type that would have such a card, and the one chosen of them. */
function useReleases(
    event: Props['event'],
    type: Props['type'],
    chosen: string | undefined,
    runStatus: string | undefined
) {
    const { client, organization, project } = useBuilder()
    const of = textOf(type?.id)
    // A release's card is of a ready or failed one; a run's, of one in the status its action takes.
    const status = (event === 'release.failed' ? 'failed' : (runStatus ?? 'ready')) as ReleaseStatus
    const list = useQuery({
        queryKey: ['card-releases', organization, project, of, status],
        queryFn: () => client.releases(project, { type: of, status: [status] }),
        enabled: of !== ''
    })
    const offered = list.data?.items ?? []
    const id = offered.find((each) => each.id === chosen)?.id
    const detail = useQuery({
        queryKey: ['card-release', organization, id],
        queryFn: () => client.release(id as string),
        enabled: id !== undefined
    })
    const release = useMemo(
        () =>
            id && detail.data
                ? releaseFromApi(detail.data.release, detail.data.changes, type, detail.data.deployments)
                : undefined,
        [id, detail.data, type]
    )

    return { offered, id, release, failed: list.isError || detail.isError }
}

/** What the renderers say they cut or left out, each once. */
function Cut({ warnings }: { warnings: CardIssue[] }) {
    useTranslation()
    const each = new Map(warnings.map((warning) => [warning.message, warning.words]))

    return [...each].map(([message, words]) => (
        <p key={message} className="fault fault--care">
            <WarnIcon />
            <span>{kept(words, 'message', message)}</span>
        </p>
    ))
}
