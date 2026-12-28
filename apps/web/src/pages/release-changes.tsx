// SPDX-License-Identifier: Apache-2.0
// What is in a release, newest first, under what each change says it is (the type of a conventional commit).
// Everything a change says is written as text.

import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ReleaseChangeView } from '../api.ts'
import { i18n } from '../i18n.ts'
import { isWebUrl } from './shown.ts'

/** How many changes are shown before the reader asks for the rest. */
const CHANGES_SHOWN = 5

/** The type of a conventional commit message, by the group its change goes under. */
const KINDS: Record<string, string> = { feat: 'New', fix: 'Fixed', perf: 'Faster' }
const ORDER = ['New', 'Fixed', 'Faster', 'Other']
const LABELS = {
    New: 'releases.groupNew',
    Fixed: 'releases.groupFixed',
    Faster: 'releases.groupFaster',
    Other: 'releases.groupOther'
} as const

/** The group a change goes under, and what is then left to say of it. */
function kindOf(message: string) {
    const [, type, scope, breaking, subject] = /^(\w+)(?:\(([^)]*)\))?(!?):\s+(.+)$/s.exec(message) ?? []
    if (!type || !Object.hasOwn(KINDS, type)) return { group: 'Other', said: message }
    const said = scope ? `${scope}: ${subject}` : subject

    return {
        group: KINDS[type] as string,
        said: breaking ? i18n.t('operate:releases.breaking', { text: said }) : (said as string)
    }
}

function grouped(changes: ReleaseChangeView[]) {
    const all = changes.map((change) => ({ change, ...kindOf(change.message) }))
    // With no type recognised there is nothing to sort by: one list, as it was sent.
    if (all.every((each) => each.group === 'Other')) return [{ label: null, items: all }]

    return ORDER.flatMap((label) => {
        const items = all.filter((each) => each.group === label)

        return items.length > 0 ? [{ label, items }] : []
    })
}

export function Changes({ changes, count }: { changes: ReleaseChangeView[]; count: number }) {
    const { t } = useTranslation('operate')
    const [all, setAll] = useState(false)

    return (
        <section aria-label={t('releases.changesSection')} className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 border-b border-ink pb-2">
                <h2 className="text-lg font-medium">{t('releases.whatInIt')}</h2>
                <p className="text-s text-ink-soft">{t('releases.changeCount', { count })}</p>
            </div>
            {grouped(all ? changes : changes.slice(0, CHANGES_SHOWN)).map(({ label, items }) => (
                <div
                    key={label ?? ''}
                    className="grid gap-x-4 gap-y-1 border-b border-line pb-3 sm:grid-cols-[6rem_minmax(0,1fr)]"
                >
                    {label && (
                        <h3 className="text-s font-medium text-ink-soft">
                            {t(LABELS[label as keyof typeof LABELS])}
                        </h3>
                    )}
                    <ul className={label ? 'space-y-2 text-sm' : 'space-y-2 text-sm sm:col-span-2'}>
                        {items.map(({ change, said }, at) => (
                            // A change has no id, and a group never changes its order.
                            // biome-ignore lint/suspicious/noArrayIndexKey: see above
                            <li key={at}>
                                <Change change={change} said={said} />
                            </li>
                        ))}
                    </ul>
                </div>
            ))}
            {changes.length > CHANGES_SHOWN && (
                <button type="button" className="underline" aria-expanded={all} onClick={() => setAll(!all)}>
                    {all ? t('releases.showFewer') : t('releases.showAll', { count: changes.length })}
                </button>
            )}
            {count > changes.length && (
                <p className="text-sm">{t('releases.keptChanges', { count: changes.length })}</p>
            )}
        </section>
    )
}

function Change({ change, said }: { change: ReleaseChangeView; said: string }) {
    const { t } = useTranslation('operate')
    const { sha, message, author, pr, prUrl, issues } = change
    const number = pr !== null && `#${pr}`
    const about = [
        author?.name,
        // Alone, a change that says nothing is named by its commit.
        message && sha && (
            <span key="sha" className="font-mono">
                {sha.slice(0, 7)}
            </span>
        ),
        prUrl && isWebUrl(prUrl) ? (
            <a key="pr" href={prUrl} target="_blank" rel="noopener noreferrer" className="underline">
                {number || t('releases.pullRequest')}
            </a>
        ) : (
            number
        ),
        issues.join(', ')
    ].filter(Boolean)

    return (
        <>
            <span className="wrap-anywhere">
                {said || <span className="font-mono">{sha.slice(0, 7)}</span>}
            </span>
            <span className="block text-xs text-ink-soft">
                {about.map((part, at) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one change stay as they are
                    <Fragment key={at}>
                        {at > 0 && ' · '}
                        {part}
                    </Fragment>
                ))}
            </span>
        </>
    )
}
