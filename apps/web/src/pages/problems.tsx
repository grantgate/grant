// SPDX-License-Identifier: Apache-2.0
// What is wrong with a control, listed under it. It takes what any check gives: issuesAt() of the draft's
// issues as they are, or those the rule tester names. A ConfigIssue has no `range`, so the draft's issues
// never get the button to show the place: ranges come from the tester's `rules[].problems`.

import { Button, ErrorIcon, WarnIcon } from '@grantgate/ui'
import type { Joined, Words } from '@grantgate/words'
import { useId } from 'react'
import { i18n, useLocale } from '../i18n.ts'
import { Finding } from '../said.tsx'

export interface Found {
    code: string
    severity: 'error' | 'warning'
    /** Says how to mend it; what stands between two backticks is shown as code. */
    message: string
    words?: Words | Joined | undefined
    /** The message is the page's own, in its language already. */
    own?: true
    /** Where it was found, as the page says it: written before the message. */
    lead?: string
    /** Offsets in the control's text, where the check could tell. */
    range?: { start: number; end: number }
}

/** The ids of the messages listed under `id`, for the control to be described by. */
export const messageIds = (id: string, found: readonly Found[]) => found.map((_, at) => `${id}-${at}`)

// Only a pair with something between it is code: a message may quote a backtick that was typed.
export const coded = (message: string) =>
    message.split(/`([^`]+)`/).map((part, at) =>
        // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one sentence, in their order
        at % 2 ? <code key={at}>{part}</code> : part
    )

export function Problems({
    found,
    id,
    onShow
}: {
    found: readonly Found[]
    id?: string
    /** Marks the place in the text; offered for the problems whose range holds something. */
    onShow?: (range: NonNullable<Found['range']>) => void
}) {
    useLocale()
    const own = useId()
    const messages = messageIds(id ?? own, found)

    // Nothing announces them as they come: they change while a name is half typed.
    return (
        <div id={id}>
            {found.map((each, at) => {
                const { code, severity, message, range, lead } = each
                const error = severity === 'error'

                return (
                    <p
                        // biome-ignore lint/suspicious/noArrayIndexKey: a check may say one thing twice
                        key={`${code}-${at}`}
                        className={error ? 'fault' : 'fault fault--care'}
                    >
                        {error ? <ErrorIcon /> : <WarnIcon />}
                        <span>
                            <span id={messages[at]}>
                                <span className="sr-only">
                                    {error
                                        ? i18n.t('errors:problems.error')
                                        : i18n.t('errors:problems.warning')}{' '}
                                </span>
                                {lead && <>{coded(lead)}: </>}
                                {each.own ? coded(message) : <Finding issue={each} show={coded} />}
                            </span>
                            {/* Under the sentence: beside it, a small screen has no room for both. */}
                            {onShow && range && range.start < range.end && (
                                <Button
                                    variant="quiet"
                                    size="s"
                                    className="-ms-3 flex"
                                    aria-describedby={messages[at]}
                                    onClick={() => onShow(range)}
                                >
                                    {i18n.t('errors:problems.showInText')}
                                </Button>
                            )}
                        </span>
                    </p>
                )
            })}
        </div>
    )
}
