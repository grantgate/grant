// SPDX-License-Identifier: Apache-2.0
// New release type (04 §8): its name, which tags are its releases and how they arrive. The rest has a
// default, and is changed on its page.

import { Button, ErrorIcon, Field } from '@grantgate/ui'
import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { idFor } from '../action-new.ts'
import { Dialog } from '../dialog.tsx'
import type { DraftWord } from '../draft-saver.ts'
import { NAME_LENGTH, typeItems } from '../release-type-facts.ts'
import { readPattern } from '../tag-pattern.ts'
import type { Builder } from './configure.tsx'

/** The ways a release comes in that something sends today. */
export const SENT = ['api', 'manual'] as const
export const SENT_WORDS = {
    api: 'releaseTypes.arrivesApi',
    manual: 'releaseTypes.arrivesManual'
} as const

export function NewReleaseType({
    builder,
    onClose,
    onMade
}: {
    builder: Builder
    onClose: () => void
    onMade: (id: string) => void
}) {
    const { t } = useTranslation('build')
    const { document: draft, published, canEdit, edit } = builder
    const form = useId()
    const [name, setName] = useState('')
    const [pattern, setPattern] = useState('')
    const [ways, setWays] = useState<readonly (typeof SENT)[number][]>(['api'])
    const [tried, setTried] = useState(false)
    // The pattern that was said to take every tag, and pressed for again.
    const [meant, setMeant] = useState<string>()
    const [refused, setRefused] = useState<DraftWord>()
    const reading = readPattern('glob', pattern.trim())
    const asks = reading.all !== undefined && meant === pattern.trim()

    const create = (event: FormEvent) => {
        event.preventDefault()
        setTried(true)
        const value = pattern.trim()
        if (!canEdit || !name.trim() || !value || reading.wrong) return
        if (reading.all && meant !== value) {
            setMeant(value)
            return
        }

        const sources = SENT.filter((way) => ways.includes(way)).map((kind) => ({ kind }))
        const types = typeItems(draft)
        const id = idFor(name, [...types, ...typeItems(published)], 'release-type')
        const made = {
            id,
            name: name.trim(),
            // A list with nothing in it is left out, as on the type's own page.
            detection: sources.length ? { sources } : {},
            matching: { tagPattern: { value } }
        }
        const why = edit(['releaseTypes'], [...types, made], 'choice')
        setRefused(why)
        if (why === undefined) onMade(id)
    }
    const wrong = reading.wrong
        ? t('releaseTypes.patternWrong', { why: reading.wrong })
        : tried && !pattern.trim()
          ? t('releaseTypes.givePattern')
          : undefined

    return (
        <Dialog
            title={t('releaseTypes.new')}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('releaseTypes.cancel')}</Button>
                    <Button type="submit" form={form} variant="main" disabled={!canEdit}>
                        {asks
                            ? t(
                                  reading.all === 'flat'
                                      ? 'releaseTypes.createTakingFlat'
                                      : 'releaseTypes.createTakingAll'
                              )
                            : t('releaseTypes.create')}
                    </Button>
                </>
            }
        >
            <form id={form} className="newrule" onSubmit={create} noValidate>
                <Field
                    label={t('releaseTypes.name')}
                    value={name}
                    maxLength={NAME_LENGTH}
                    autoFocus
                    onChange={(event) => setName(event.target.value)}
                    error={tried && !name.trim() ? t('releaseTypes.giveName') : undefined}
                />
                <div data-help="releaseType.matching.tagPattern">
                    <Field
                        label={t('releaseTypes.pattern')}
                        hint={t('releaseTypes.patternStars')}
                        className="input--code"
                        value={pattern}
                        maxLength={512}
                        spellCheck={false}
                        autoCapitalize="off"
                        onChange={(event) => setPattern(event.target.value)}
                        error={wrong}
                    />
                </div>
                <fieldset className="control">
                    <legend className="label">{t('releaseTypes.arrival')}</legend>
                    {SENT.map((way) => (
                        <label key={way} className="check">
                            <input
                                type="checkbox"
                                checked={ways.includes(way)}
                                onChange={(event) =>
                                    setWays(
                                        event.target.checked
                                            ? [...ways, way]
                                            : ways.filter((each) => each !== way)
                                    )
                                }
                            />
                            {t(SENT_WORDS[way])}
                        </label>
                    ))}
                </fieldset>
                {asks && (
                    <p role="alert" className="fault fault--care">
                        <ErrorIcon />
                        <span>
                            {t(
                                reading.all === 'flat'
                                    ? 'releaseTypes.takesFlatAsk'
                                    : 'releaseTypes.takesAllAsk'
                            )}
                        </span>
                    </p>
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
