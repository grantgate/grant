// SPDX-License-Identifier: Apache-2.0
// Where a condition or a template stands, said in words, with a way to what holds it where a page shows it.

import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import type { Place } from '../variable-facts.ts'

const PLACES = {
    visible: 'variables.placeVisible',
    inputDefault: 'variables.placeInputDefault',
    inputVisible: 'variables.placeInputVisible',
    remote: 'variables.placeRemote',
    mapping: 'variables.placeMapping',
    settings: 'variables.placeSettings',
    result: 'variables.placeResult',
    when: 'variables.placeWhen',
    reason: 'variables.placeReason',
    route: 'variables.placeRoute',
    card: 'variables.placeCard',
    issueUrl: 'variables.placeIssueUrl',
    channel: 'variables.placeChannel'
} as const

/** What stands in the whole of a list that is not one. */
const LISTS = {
    action: 'variables.listActions',
    rule: 'variables.listRules',
    route: 'variables.listRoutes',
    card: 'variables.listCards',
    releaseType: 'variables.listReleaseTypes',
    channel: 'variables.listChannels',
    secret: 'variables.listSecrets'
} as const

const PAGES = {
    action: '/projects/$project/configure/actions/$action',
    rule: '/projects/$project/configure/rules/$rule',
    releaseType: '/projects/$project/configure/release-types/$type'
} as const

/** Where a text stands, in words, with a way to what holds it where a page shows it. */
export function Where({ project, place }: { project: string; place: Place }) {
    const { t } = useTranslation('build')
    const { owner, part } = place

    if (owner.whole) return t(LISTS[owner.kind])

    const words = t(PLACES[part], { name: owner.name || t('variables.unnamed') })
    const params = { project, action: owner.id, rule: owner.id, type: owner.id }

    return owner.id && owner.kind in PAGES ? (
        <Link to={PAGES[owner.kind as keyof typeof PAGES]} params={params} className="underline">
            {words}
        </Link>
    ) : (
        words
    )
}

export function Places({ project, places }: { project: string; places: readonly Place[] }) {
    return (
        <ul className="varplaces">
            {places.map((place, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: two places may be called the same
                <li key={at}>
                    <Where project={project} place={place} />
                </li>
            ))}
        </ul>
    )
}
