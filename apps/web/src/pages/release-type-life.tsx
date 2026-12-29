// SPDX-License-Identifier: Apache-2.0
// From arrival to retirement (04 §8.1, 03 §7.7): when a release is ready, whether a newer one retires the
// older ones, and what announcing a tag again does. Enrichment is in the schema and nothing runs it, so what
// somebody chose of it is named and left alone.

import { useTranslation } from 'react-i18next'
import { isObject, member } from '../draft-document.ts'
import { useBuilder } from './configure.tsx'
import { Problems } from './problems.tsx'
import { Unwritable } from './release-type.tsx'
import type { TypeForm } from './release-type-tags.tsx'
import { holding, Ways } from './ways.tsx'

type Item = Record<string, unknown>

const DEFAULTS = { readyOn: 'announce', supersede: true, reannounce: 'update' } as const

/** `enrich` as publishing writes it out where nobody set it, but for `commits`: see `Lifecycle`. */
const ENRICH = {
    authors: true,
    pullRequests: true,
    changedPaths: false,
    issues: { pattern: null, urlTemplate: null },
    compareBase: 'previous_release',
    maxCommits: 250
}

/** Whether all that is written says no more than goes without saying. */
const unchosen = (value: unknown, byDefault: unknown): boolean =>
    isObject(value) && isObject(byDefault)
        ? Object.entries(value).every(([name, each]) => unchosen(each, member(byDefault, name)))
        : value === byDefault

/** The same as sentences, for who only reads: what holds where nothing is written, as the server has it. */
export function LifeSentence({ type }: { type: Item }) {
    const { t } = useTranslation('build')
    const lifecycle = type.lifecycle

    return (
        <>
            {t(
                member(lifecycle, 'readyOn') === 'fields_complete'
                    ? 'releaseTypes.saysReadyFields'
                    : 'releaseTypes.saysReadyAnnounce'
            )}{' '}
            {t(
                member(lifecycle, 'supersede') === false
                    ? 'releaseTypes.saysKeeps'
                    : 'releaseTypes.saysSupersedes'
            )}{' '}
            {t(
                member(lifecycle, 'reannounce') === 'reject'
                    ? 'releaseTypes.saysRejects'
                    : 'releaseTypes.saysUpdates'
            )}
        </>
    )
}

export function Lifecycle({ type, live, found, put }: TypeForm) {
    const { t } = useTranslation('build')
    const { document } = useBuilder()
    // Where nobody says, publishing writes whether the project has a source then, as `commits`. So `false` is
    // never somebody's choice: it may be from before there was a source, and it says what happens anyway.
    const sources = member(document, 'sources')
    const hasSource = Array.isArray(sources) && sources.length > 0
    const enrich = { ...ENRICH, commits: member(type.enrich, 'commits') !== false && hasSource }
    const lifecycle = type.lifecycle
    const before = member(live, 'lifecycle')

    /** What goes without saying is left out, unless the published type writes it. */
    const set = (name: keyof typeof DEFAULTS, value: string | boolean) => {
        const unsaid = value === DEFAULTS[name] && member(before, name) === undefined
        const others = Object.keys(isObject(lifecycle) ? lifecycle : {}).filter((each) => each !== name)

        if (unsaid && !others.length && before === undefined) put(['lifecycle'], undefined, 'choice')
        else put(['lifecycle', name], unsaid ? undefined : value, 'choice')
    }

    return (
        <>
            {lifecycle === undefined || isObject(lifecycle) ? (
                <>
                    <Ways
                        legend={t('releaseTypes.readyWhen')}
                        name="readyOn"
                        options={[
                            [
                                'announce',
                                t('releaseTypes.readyAnnounce'),
                                t('releaseTypes.readyAnnounceWhat')
                            ],
                            [
                                'fields_complete',
                                t('releaseTypes.readyFields'),
                                t('releaseTypes.readyFieldsWhat')
                            ]
                        ]}
                        chosen={holding(member(lifecycle, 'readyOn'), DEFAULTS.readyOn)}
                        onChoose={(value) => set('readyOn', value)}
                        found={found('lifecycle', 'readyOn')}
                    />
                    <label className="check" data-help="releaseType.lifecycle.supersede">
                        <input
                            type="checkbox"
                            checked={member(lifecycle, 'supersede') !== false}
                            onChange={(event) => set('supersede', event.target.checked)}
                        />
                        {t('releaseTypes.supersede')}
                    </label>
                    <p className="help">{t('releaseTypes.supersedeHelp')}</p>
                    {found('lifecycle', 'supersede').length > 0 && (
                        <Problems found={found('lifecycle', 'supersede')} />
                    )}
                    <div data-help="releaseType.lifecycle.reannounce">
                        <Ways
                            legend={t('releaseTypes.again')}
                            name="reannounce"
                            options={[
                                ['update', t('releaseTypes.againUpdate'), t('releaseTypes.againUpdateWhat')],
                                ['reject', t('releaseTypes.againReject'), t('releaseTypes.againRejectWhat')]
                            ]}
                            chosen={holding(member(lifecycle, 'reannounce'), DEFAULTS.reannounce)}
                            onChoose={(value) => set('reannounce', value)}
                            found={found('lifecycle', 'reannounce')}
                        />
                    </div>
                </>
            ) : (
                <Unwritable what={t('releaseTypes.life')} />
            )}
            {type.enrich !== undefined && !unchosen(type.enrich, enrich) && (
                <p className="help">{t('releaseTypes.enrich')}</p>
            )}
            {found('enrich').length > 0 && <Problems found={found('enrich')} />}
        </>
    )
}
