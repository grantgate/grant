// SPDX-License-Identifier: Apache-2.0
// "Send a test card" on a channel's row (04 §13.1). The server sends one card to the channel as it is saved,
// so what waits to be saved goes first. What became of it stays by the row until the next press or a change
// of the channel. Where the page can know the server would refuse, it says why and offers no button.

import { channelTestStanding, VAR_NAME } from '@grantgate/config-model'
import { Button, ErrorIcon, WarnIcon } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, type ChannelTested, type ProjectSecretsView } from '../api.ts'
import { unshownTarget } from '../channel-edits.ts'
import { byWebhook, KEY_SECRET } from '../channel-facts.ts'
import { type Item, textOf } from '../environment-facts.ts'
import { useAskAgainWhenRefused } from '../org-gate.tsx'
import { kept } from '../said.tsx'
import { ErrorNote } from '../ui.tsx'
import type { Builder } from './configure.tsx'

/** What the project's Secrets page tells of the addresses webhook channels post to. */
export interface Addresses {
    data: ProjectSecretsView | undefined
    /** Being read for the first time: nothing is said of an address until it is known. */
    reading: boolean
}

type Result =
    | { kind: 'answered'; answer: ChannelTested }
    | { kind: 'refused'; error: ApiError }
    | { kind: 'unsaved' }
    | { kind: 'lost' }

type Blocked =
    | { why: 'publishFirst' | 'noName' }
    /** `connection`: where the caller may set the address; without one they are told who may. */
    | { why: 'noAddress' | 'askForAddress'; name: string; connection: string }

/** Why the server would refuse a test of the channel or find nothing to post to, as far as a page can know. */
function blockedBy(
    builder: Builder,
    channel: Item,
    connectionId: string,
    addresses: Addresses
): Blocked | 'reading' | 'unfit' | undefined {
    if (channelTestStanding(builder.document, builder.published, channel.id) === 'publish_first') {
        return { why: 'publishFirst' }
    }
    // No card would go to such a target: its row says what is wrong with it and what to write.
    if (!byWebhook(channel)) return unshownTarget(channel) ? 'unfit' : undefined
    const name = textOf(channel.target)
    if (!VAR_NAME.test(name) || name === KEY_SECRET) return { why: 'noName' }
    if (addresses.reading) return 'reading'
    // Nothing is known of a connection the list does not tell to keep addresses of projects.
    const keeper = addresses.data?.connections.find(
        (each) => each.id.toLowerCase() === connectionId.toLowerCase() && each.keeps === 'address'
    )
    const there =
        !keeper ||
        keeper.secrets.includes(name) ||
        addresses.data?.items.some((each) => each.connectionId === keeper.id && each.name === name)
    if (there) return undefined
    const why = keeper.change === 'protected' ? 'askForAddress' : 'noAddress'

    return { why, name, connection: keeper.id }
}

export function ChannelTest({
    builder,
    channel,
    name,
    connectionId,
    addresses
}: {
    builder: Builder
    channel: Item
    /** What the row calls the channel. */
    name: string
    connectionId: string
    addresses: Addresses
}) {
    const { t } = useTranslation('build')
    const { project, client, stopped } = builder
    const askAgain = useAskAgainWhenRefused()
    const written = JSON.stringify(channel)
    const latest = useRef(written)
    latest.current = written
    // Set as the button is pressed, before the page has drawn it busy: one press, one card.
    const pressed = useRef(false)
    const [sending, setSending] = useState(false)
    const [held, setHeld] = useState<{ of: string; result: Result }>()
    // What was said was of the channel as it was, and does not come back if it is changed back.
    if (held && held.of !== written) setHeld(undefined)
    // The draft saves by itself: once it has, there is nothing left to say of that.
    if (held?.result.kind === 'unsaved' && builder.saved) setHeld(undefined)
    const result = held?.result
    const blocked = blockedBy(builder, channel, connectionId, addresses)

    const press = async () => {
        if (pressed.current) return
        pressed.current = true
        setSending(true)
        setHeld(undefined)
        let of = latest.current
        let next: Result

        try {
            if (await builder.flush()) {
                of = latest.current
                next = { kind: 'answered', answer: await client.testChannel(project, textOf(channel.id)) }
            } else {
                next = { kind: 'unsaved' }
            }
        } catch (error) {
            askAgain(error)
            // A refusal is said by the server. Without one, the card may have gone.
            next =
                error instanceof ApiError && error.status >= 400 && error.status < 500
                    ? { kind: 'refused', error }
                    : { kind: 'lost' }
        }

        pressed.current = false
        setSending(false)
        setHeld({ of, result: next })
    }

    return (
        <div className="channels__test">
            {blocked === undefined && (
                <Button
                    variant="quiet"
                    size="s"
                    busy={sending}
                    disabled={stopped}
                    aria-label={t('channels.test.named', { name })}
                    onClick={press}
                >
                    {t('channels.test.button')}
                </Button>
            )}
            {typeof blocked === 'object' && (
                <p className="soft">
                    {t(`channels.test.${blocked.why}`, { name: 'name' in blocked ? blocked.name : '' })}
                    {blocked.why === 'noAddress' && (
                        <>
                            {' '}
                            <Link
                                to="/projects/$project/configure/variables"
                                params={{ project }}
                                search={{ secret: blocked.name, connection: blocked.connection }}
                                className="underline"
                            >
                                {t('channels.form.openSecret', { name: blocked.name })}
                            </Link>
                        </>
                    )}
                </p>
            )}
            {/* Always there, so that a screen reader is told what appears in it. */}
            <div role="status">
                {sending && <p className="soft">{t('channels.test.sending')}</p>}
                {result && <Said result={result} />}
            </div>
            {result?.kind === 'refused' && <ErrorNote error={result.error} />}
        </div>
    )
}

/** What became of the press; a refusal is said apart, as every refusal of the server is. */
function Said({ result }: { result: Result }) {
    const { t } = useTranslation('build')
    if (result.kind === 'refused') return null

    if (result.kind !== 'answered') {
        return (
            <p className={result.kind === 'unsaved' ? 'fault' : 'fault fault--care'}>
                {result.kind === 'unsaved' ? <ErrorIcon /> : <WarnIcon />}
                <span>{t(`channels.test.${result.kind}`)}</span>
            </p>
        )
    }

    const { outcome, message, hint, words, retryAfterSeconds } = result.answer
    const told = (
        <span>
            {outcome === 'failed' && <>{t('channels.test.failed')} </>}
            {kept(words, 'message', message)}
            {hint !== undefined && <> {kept(words, 'hint', hint)}</>}
            {retryAfterSeconds !== undefined && (
                <> {t('channels.test.retryAfter', { count: retryAfterSeconds })}</>
            )}
        </span>
    )

    if (outcome === 'sent') return <p>{told}</p>

    return (
        <p className={outcome === 'failed' ? 'fault' : 'fault fault--care'}>
            {outcome === 'failed' ? <ErrorIcon /> : <WarnIcon />}
            {told}
        </p>
    )
}
