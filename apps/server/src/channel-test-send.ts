// SPDX-License-Identifier: Apache-2.0
// One try at one test card: sent as a card job sends, once and with no retry, and what became of it said
// without claiming more than Grant knows.

import { type TestCardInput, testCard } from '@grantgate/card-model'
import type { Channel } from '@grantgate/config-model'
import { ConnectorError } from '@grantgate/connector-sdk'
import type { Clock } from '@grantgate/core'
import { type Joined, said, type Words } from '@grantgate/words'
import { type CardNotifier, type ChannelPace, heed, mayHaveArrived } from './card-delivery.ts'
import { logFields } from './error-text.ts'
import { failureOf } from './jobs.ts'

/** A send is waited for this long, then told to stop. */
export const CHANNEL_TEST_TIMEOUT_MS = 15_000
/** Told to stop, a connector has this long to say how far it got. */
export const CHANNEL_TEST_STOPPING_MS = 1000

export interface TestAnswer {
    outcome: 'sent' | 'failed' | 'unknown'
    message: string
    hint?: string
    words?: Words | Joined
    retryAfterSeconds?: number
}

const sent = (): TestAnswer => ({
    outcome: 'sent',
    ...said('channel_test.sent', { message: 'The card was sent. Look for it in the chat.' })
})

const unknown = (): TestAnswer => ({
    outcome: 'unknown',
    ...said('channel_test.unknown', {
        message: 'Grant does not know whether the card arrived.',
        hint: 'Look in the chat before you send another.'
    })
})

/** That the send was given up at its time limit, before anything reached the chat. */
const timedOut = (): TestAnswer => ({
    outcome: 'failed',
    ...said('channel_test.timed_out', {
        message: 'The chat could not be reached in time, so the card was not sent.',
        hint: 'Try again. If it keeps happening, check the network between Grant and the chat.'
    })
})

/** That the time was gone before the send began, so nothing was sent: not the chat's doing. */
export const notStarted = (): TestAnswer => ({
    outcome: 'failed',
    ...said('channel_test.not_started', {
        message: 'Grant could not get the card ready in time, so it was not sent.',
        hint: 'Try again. If it keeps happening, check that Grant’s database answers.'
    })
})

/** What `work` gives, or nothing once `stop` aborts: a read that never returns is answered all the same. */
export function unlessStopped<T>(work: Promise<T>, stop: AbortSignal): Promise<T | undefined> {
    const stopped = new Promise<undefined>((resolve) => {
        if (stop.aborted) resolve(undefined)
        else stop.addEventListener('abort', () => resolve(undefined), { once: true })
    })

    return Promise.race([work, stopped])
}

/** A chat's 400 is about the card, and its advice is of the Card Designer, which has no test card. */
function forATest(error: ConnectorError) {
    if (error.code !== 'invalid_request' || error.options.providerStatus !== 400) return error

    const { hint, words } = said('channel_test.card_refused', {
        hint: 'A test card holds only names and a link. Check where the channel posts; if that is right, report this with the time of the test.'
    })

    return error.amended({ hint, words })
}

function failed(error: ConnectorError): TestAnswer {
    const { hint, words, retryAfterMs } = error.options

    return {
        outcome: 'failed',
        message: error.message,
        ...(hint !== undefined && { hint }),
        ...(words && { words }),
        ...(retryAfterMs !== undefined && { retryAfterSeconds: Math.ceil(retryAfterMs / 1000) })
    }
}

/** The platform said it took the message, and only did not say where it is: there is nothing to edit later. */
const takenUnnamed = (error: unknown) => {
    if (!(error instanceof ConnectorError) || error.code !== 'unknown') return false
    const { sentToProvider, providerStatus = 0 } = error.options

    return sentToProvider === 'yes' && providerStatus >= 200 && providerStatus < 300
}

export interface TestSend {
    card: CardNotifier
    projectId: string
    channel: Channel
    input: TestCardInput
    /** The one the card jobs heed: a chat that asked to slow down is left alone by both. */
    pace: ChannelPace
    clock: Clock
    log: { warn(fields: object, message: string): void }
}

/** Sends the card, and answers by `stop` at the latest, a moment given to a connector that heeds it. */
export async function sendTestCard(
    { card, projectId, channel, input, pace, clock, log }: TestSend,
    stop: AbortSignal
): Promise<TestAnswer> {
    const mode = channel.mode ?? 'app'
    const noted = (answer: TestAnswer, error: unknown) => {
        const fields = { projectId, channel: channel.id, ...logFields(error) }
        log.warn(fields, `a test card: ${answer.outcome}`)

        return answer
    }
    // Nothing is posted past the limit, and no connector is counted on to see that for itself.
    if (stop.aborted) return noted(notStarted(), stop.reason)

    const attempt = async () => {
        let message: ReturnType<typeof card.notifier.render>

        try {
            message = card.notifier.render(testCard(input), { mode })
        } catch (thrown) {
            return noted({ outcome: 'failed', message: failureOf(thrown).message }, thrown)
        }

        try {
            await card.notifier.post({ mode, address: channel.target }, message)
        } catch (thrown) {
            // Held where the chat asked to slow down, for the card jobs too.
            const now = clock.now().getTime()
            const error = heed(pace, projectId, channel, now, card.withheld?.(thrown) ?? thrown)

            if (!takenUnnamed(thrown)) {
                // Only a `ConnectorError` can say nothing arrived.
                if (!(error instanceof ConnectorError) || mayHaveArrived(error)) {
                    return noted(unknown(), error)
                }

                // The log is not to advise what the answer may not either.
                const advised = forATest(error)

                return noted(stop.aborted ? timedOut() : failed(advised), advised)
            }
        }

        pace.sent(projectId, channel)

        return sent()
    }
    // A connector that does not heed its signal is answered for all the same.
    const expired = new Promise<TestAnswer>((resolve) => {
        const give = () => setTimeout(() => resolve(unknown()), CHANNEL_TEST_STOPPING_MS)
        stop.addEventListener('abort', give, { once: true })
    })

    return Promise.race([attempt(), expired])
}
