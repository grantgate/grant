// SPDX-License-Identifier: Apache-2.0
// New rule (04 §11.1): its name, and what to start it from. The rest is filled in on its page, which says
// what is still to do.

import { deploymentField, deploymentPlace, writeRows } from '@grantgate/expression/rows'
import { Button, ErrorIcon, Field } from '@grantgate/ui'
import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { actionsOf, environmentsOf, strings } from '../action-facts.ts'
import { idFor } from '../action-new.ts'
import { Dialog } from '../dialog.tsx'
import { member } from '../draft-document.ts'
import type { DraftWord } from '../draft-saver.ts'
import { environmentItems } from '../environment-facts.ts'
import { rulesOf } from '../rule-words.ts'
import { Choices } from './choices.tsx'
import type { Builder } from './configure.tsx'

const STARTS = [
    { key: 'rules.startEmpty', when: '' },
    {
        key: 'rules.startPatch',
        when: 'release.version.patch == 0'
    }
] as const

/**
 * Whether the line of environments says which comes after which: every one by its place in the list, or every
 * one by an `order` of its own. With some written and some not, or two the same, it does not.
 */
function lineIsClear(document: unknown) {
    const written = environmentItems(document).map(({ order }) => order)

    return (
        written.every((order) => order === undefined) ||
        (written.every((order) => typeof order === 'number') && new Set(written).size === written.length)
    )
}

/**
 * One for each environment that others may wait for: what holds those back until the release has succeeded
 * there. `others` are the ones to choose from, never that one itself, where it has to be run first; `after`
 * those that the line puts after it, none where it does not say.
 */
function waitStarts(document: unknown) {
    const places = environmentsOf(document)
    const clear = lineIsClear(document)

    return places.flatMap((place, at) => {
        const others = places.filter(({ id }) => id !== place.id)
        const after = clear ? places.slice(at + 1).map(({ id }) => id) : []
        const field = deploymentField(place.id)
        if (!others.length || (clear && !after.length) || deploymentPlace(field) === undefined) return []

        const written = writeRows({ join: 'all', items: [{ field, op: 'is_not', value: 'succeeded' }] })

        return 'source' in written
            ? {
                  value: `after:${place.id}`,
                  id: place.id,
                  name: place.name,
                  when: written.source,
                  others,
                  after
              }
            : []
    })
}

/** The actions that deploy to one of these environments: their runs there count. */
const deployingTo = (document: unknown, places: readonly string[]) =>
    actionsOf(document).flatMap((action) => {
        const { id, label } = action
        const deploys =
            member(action, 'deploys') !== false &&
            strings(member(action.availability, 'environments')).some((each) => places.includes(each))

        return deploys && typeof id === 'string' ? { id, name: typeof label === 'string' ? label : id } : []
    })

export function NewRule({
    builder,
    then = {},
    onClose,
    onMade
}: {
    builder: Builder
    /** What it does from the start, such as with the action it is made for. */
    then?: Record<string, unknown>
    onClose: () => void
    onMade: (id: string) => void
}) {
    const { t } = useTranslation('build')
    const { document: draft, published, canEdit, edit } = builder
    const form = useId()
    const starts = useId()
    const [name, setName] = useState('')
    const [start, setStart] = useState('rules.startEmpty')
    const [tried, setTried] = useState(false)
    const [refused, setRefused] = useState<DraftWord>()
    // What a person has ticked of the environments to hold, in place of those the line puts after.
    const [ticked, setTicked] = useState<string[]>()
    // What it is made for says what it does already, and may be what no waiting rule should do.
    const waits = Object.keys(then).length ? [] : waitStarts(draft)
    const wait = waits.find((each) => each.value === start)
    const held = wait ? (ticked ?? wait.after) : []
    const counted = wait ? deployingTo(draft, [wait.id]).map(({ name }) => name) : []

    const create = (event: FormEvent) => {
        event.preventDefault()
        setTried(true)
        if (!canEdit || !name.trim() || (wait && !held.length)) return

        const rules = rulesOf(draft)
        // Last, under the rules there are: none of them is overruled by one not finished yet.
        const id = idFor(name, [...rules, ...rulesOf(published)], 'rule')
        // It holds back, as a warning would hold nothing.
        const disable = wait ? deployingTo(draft, held).map(({ id }) => id) : []
        const made = {
            id,
            name: name.trim(),
            when: wait?.when ?? STARTS.find((each) => each.key === start)?.when ?? '',
            // biome-ignore lint/suspicious/noThenProperty: Canonical config field; a rule is not a promise.
            then: disable.length ? { disable } : then,
            ...(wait && { appliesTo: { environments: held } }),
            reason: ''
        }
        const why = edit(['rules'], [...rules, made], 'choice')
        setRefused(why)
        if (why === undefined) onMade(id)
    }

    return (
        <Dialog
            title={t('rules.newRule')}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('rules.cancel')}</Button>
                    <Button type="submit" form={form} variant="main" disabled={!canEdit}>
                        {t('rules.create')}
                    </Button>
                </>
            }
        >
            <form id={form} className="newrule" onSubmit={create} noValidate>
                <Field
                    label={t('rules.name')}
                    value={name}
                    maxLength={60}
                    autoFocus
                    onChange={(event) => setName(event.target.value)}
                    error={tried && !name.trim() ? t('rules.giveName') : undefined}
                />
                <fieldset className="control">
                    <legend className="label">{t('rules.startFrom')}</legend>
                    {[
                        ...STARTS.map(({ key }) => ({ value: key as string, words: t(key) })),
                        ...waits.map(({ value, name: place }) => ({
                            value,
                            words: t('rules.startAfter', { place })
                        }))
                    ].map((each) => (
                        <label key={each.value} className="check">
                            <input
                                type="radio"
                                name={starts}
                                checked={start === each.value}
                                onChange={() => {
                                    setStart(each.value)
                                    setTicked(undefined)
                                }}
                            />
                            {each.words}
                        </label>
                    ))}
                </fieldset>
                {wait && (
                    <p className="help">
                        {counted.length
                            ? t('rules.countsThere', { actions: counted.join(', ') })
                            : t('rules.countsNothing', { place: wait.name })}
                    </p>
                )}
                {wait && (
                    <Choices
                        legend={t('rules.holdIn')}
                        options={wait.others}
                        chosen={held}
                        onChoose={setTicked}
                        error={tried && !held.length ? t('rules.chooseHeld') : undefined}
                    >
                        <p className="help">{t('rules.holdOpen', { place: wait.name })}</p>
                        {!wait.after.length && (
                            <p className="help">{t('rules.holdUnordered', { place: wait.name })}</p>
                        )}
                    </Choices>
                )}
                {refused && (
                    <p role="alert" className="fault">
                        <ErrorIcon />
                        <span>{t(refused)}</span>
                    </p>
                )}
            </form>
        </Dialog>
    )
}
