// SPDX-License-Identifier: Apache-2.0
// The cells of a row of the releases list that are more than a word.

import { CopyIcon } from '@grantgate/ui'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ListedRelease, ReleaseView } from '../api.ts'
import { PlaceFlag } from '../place-flag.tsx'
import { StatusStamp } from '../status.tsx'
import { type Place, ranIn } from './release-ran.ts'

/** Where a release ran: a flag and a stamp for each place, in the order of the line. */
export function RanCell({ release, places }: { release: ListedRelease; places: Place[] }) {
    const { t } = useTranslation('operate')
    const shown = ranIn(release, places)
    const { onlyWithoutEnvironment, olderRunsNotRead } = release.ran

    return (
        <span className="ran">
            {shown.map(({ place, status, build }) => (
                <span key={place.id} className="ran__place">
                    <span className="ran__at">
                        <PlaceFlag name={place.name} color={place.color} protected={place.protected} />
                        <StatusStamp run={status} bare={status === 'succeeded' && build === undefined} />
                    </span>
                    {build !== undefined && (
                        <span className="text-ink-soft">{t('releases.ofBuild', { build })}</span>
                    )}
                </span>
            ))}
            {olderRunsNotRead ? (
                <span className="text-ink-soft">{t('releases.olderRunsNotRead')}</span>
            ) : (
                shown.length === 0 && (
                    <span className="text-ink-soft">
                        {onlyWithoutEnvironment ? t('releases.inNoEnvironment') : t('releases.nowhereYet')}
                    </span>
                )
            )}
        </span>
    )
}

/** How many faces stand before the rest are counted. */
const FACES = 3

/** How long a row says that its commit was copied. */
const SAID_FOR = 4000

/** The first letters of the first two words. A Thai vowel written before its consonant is passed over. */
export const initials = (name: string) =>
    name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((word) => Array.from(word.replace(/^[\u0E40-\u0E44]+/, ''))[0] ?? '')
        .join('')
        .toUpperCase() || '?'

export function Authors({ authors }: { authors: ReleaseView['authors'] }) {
    if (authors.length === 0) return null
    const names = authors.map((author) => author.name).join(', ')

    return (
        <span className="faces" title={names}>
            {authors.slice(0, FACES).map((author, at) => (
                // Two authors may share a name, and the list does not change under the row.
                // biome-ignore lint/suspicious/noArrayIndexKey: the order is the server's and is not edited
                <span key={at} className="face" aria-hidden="true">
                    {initials(author.name)}
                </span>
            ))}
            {authors.length > FACES && (
                <span className="face" aria-hidden="true">
                    +{authors.length - FACES}
                </span>
            )}
            <span className="sr">{names}</span>
        </span>
    )
}

export function Commit({ sha }: { sha: string }) {
    const { t } = useTranslation('operate')
    const [said, setSaid] = useState<'copied' | 'refused'>()
    const short = sha.slice(0, 9)

    // What to do after a refusal stays; that it worked has been heard by then.
    useEffect(() => {
        if (said !== 'copied') return
        const timer = setTimeout(() => setSaid(undefined), SAID_FOR)

        return () => clearTimeout(timer)
    }, [said])

    async function copy() {
        // Emptied first, so that the same words are said again.
        setSaid(undefined)
        try {
            await navigator.clipboard.writeText(sha)
            setSaid('copied')
        } catch {
            setSaid('refused')
        }
    }

    return (
        <>
            <span className="sha" title={sha}>
                {short}
                {/* No clipboard outside https and localhost. */}
                {navigator.clipboard && (
                    <button
                        type="button"
                        className="iconbtn over"
                        aria-label={t('releases.copySha', { sha: short })}
                        onClick={() => void copy()}
                    >
                        <CopyIcon />
                    </button>
                )}
            </span>
            <span role="status" className={`ledger__under${said === 'refused' ? ' sha__refused' : ''}`}>
                {said === 'copied' && t('releases.copied')}
                {said === 'refused' && t('releases.copyRefused')}
            </span>
        </>
    )
}
