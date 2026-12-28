// SPDX-License-Identifier: Apache-2.0
// New rule (04 §11.1): its name, and what to start its condition from. The rest is filled in on its page,
// which says what is still to do.

import { Button, ErrorIcon, Field } from '@grantgate/ui'
import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { idFor } from '../action-new.ts'
import { Dialog } from '../dialog.tsx'
import type { DraftWord } from '../draft-saver.ts'
import { rulesOf } from '../rule-words.ts'
import type { Builder } from './configure.tsx'

const STARTS = [
    { key: 'rules.startEmpty', when: '' },
    {
        key: 'rules.startPatch',
        when: 'release.version.patch == 0'
    }
] as const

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
    const [when, setWhen] = useState('')
    const [tried, setTried] = useState(false)
    const [refused, setRefused] = useState<DraftWord>()

    const create = (event: FormEvent) => {
        event.preventDefault()
        setTried(true)
        if (!canEdit || !name.trim()) return

        const rules = rulesOf(draft)
        // Last, under the rules there are: none of them is overruled by one not finished yet.
        const id = idFor(name, [...rules, ...rulesOf(published)], 'rule')
        const made = { id, name: name.trim(), when, then, reason: '' }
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
                    {STARTS.map((start) => (
                        <label key={start.key} className="check">
                            <input
                                type="radio"
                                name={starts}
                                checked={when === start.when}
                                onChange={() => setWhen(start.when)}
                            />
                            {t(start.key)}
                        </label>
                    ))}
                </fieldset>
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
