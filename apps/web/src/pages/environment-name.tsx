// SPDX-License-Identifier: Apache-2.0
// The name and colour of an environment (04 §7.1), for one being added or changed. Its id is made from the
// name once, as runs, rules and availability go by it.

import { COLOR_TOKENS, type ColorToken } from '@grantgate/config-model'
import { Button, ErrorIcon, Field } from '@grantgate/ui'
import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Dialog } from '../dialog.tsx'
import type { Located } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { type Item, knownColor, textOf } from '../environment-facts.ts'
import { Problems } from './problems.tsx'

/** What the dialog set: all of it for a new one, and for one being changed only what was changed in it. */
export interface Named {
    name: string | undefined
    color: ColorToken | undefined
}

export function EnvironmentName({
    environment,
    color: held,
    others,
    canEdit,
    found = [],
    onSave,
    onClose
}: {
    /** The one being changed; none while one is added. */
    environment?: Item
    /** The colour it shows now, or the one a new one would get. */
    color: string
    /** The names taken by the others. */
    others: readonly string[]
    canEdit: boolean
    found?: readonly Located[]
    /** Why the draft did not take it, if it did not. */
    onSave: (named: Named) => DraftWord | undefined
    onClose: () => void
}) {
    const { t } = useTranslation('build')
    const form = useId()
    const group = useId()
    const written = textOf(environment?.name)
    // As it was when opened: someone else's change since then is not written back over.
    const [opened] = useState(() => ({ name: written, color: knownColor(held) }))
    const [name, setName] = useState(opened.name)
    const [color, setColor] = useState(opened.color)
    const [tried, setTried] = useState(false)
    const [refused, setRefused] = useState<DraftWord>()
    const taken = others.some((each) => each.trim().toLowerCase() === name.trim().toLowerCase())
    const problem = !name.trim()
        ? t('environments.name.give')
        : taken && name.trim() !== opened.name.trim()
          ? t('environments.name.taken')
          : undefined

    const save = (event: FormEvent) => {
        event.preventDefault()
        setTried(true)
        if (!canEdit || problem) return

        const why = onSave({
            name: environment && name === opened.name ? undefined : name.trim(),
            color: environment && color === opened.color ? undefined : color
        })
        setRefused(why)
        if (why === undefined) onClose()
    }

    return (
        <Dialog
            title={
                environment
                    ? t('environments.name.titleChange', { name: written || textOf(environment.id) })
                    : t('environments.name.titleAdd')
            }
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('environments.cancel')}</Button>
                    <Button type="submit" form={form} variant="main" disabled={!canEdit}>
                        {environment ? t('environments.name.save') : t('environments.name.add')}
                    </Button>
                </>
            }
        >
            <form id={form} className="envname" onSubmit={save} noValidate>
                <Field
                    label={t('environments.name.label')}
                    value={name}
                    maxLength={60}
                    autoFocus
                    onChange={(event) => setName(event.target.value)}
                    error={tried ? problem : undefined}
                />
                <fieldset className="control">
                    <legend className="label">{t('environments.name.color')}</legend>
                    <div className="swatches">
                        {COLOR_TOKENS.map((token) => (
                            <label key={token} data-place={token}>
                                <input
                                    type="radio"
                                    name={group}
                                    checked={color === token}
                                    onChange={() => setColor(token)}
                                />
                                <span>{t(`environments.color.${token}`)}</span>
                            </label>
                        ))}
                    </div>
                </fieldset>
                {environment && typeof environment.id === 'string' && (
                    <p className="help">{t('environments.name.id', { id: environment.id })}</p>
                )}
                {found.length > 0 && <Problems found={found} />}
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
