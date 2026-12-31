// SPDX-License-Identifier: Apache-2.0
// When a rule holds: as rows where the condition can be shown as them, and as the expression it is. Only the
// expression is kept.

import type { RowScope } from '@grantgate/expression/rows'
import { Button, ErrorIcon, Note } from '@grantgate/ui'
import { useEffect, useId, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { HelpButton } from '../help-button.tsx'
import type { HelpTopic } from '../help-topics.ts'
import { declaredFieldsOf } from '../release-fields.ts'
import { eventFields } from '../route-words.ts'
import { type Form, shownAsRows, textOfForm } from '../rows-form.ts'
import { Conditions, type Made } from './conditions.tsx'
import { useUnfinished } from './configure.tsx'
import { ExpressionField } from './expression-field.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { type Found, messageIds, Problems } from './problems.tsx'

/** The shape of a configuration allows no condition at all, and the server's words for it say little. */
const none = (message: string): Found[] => [
    { code: 'condition.empty', severity: 'error', message, own: true }
]

/** The words for a condition that takes everything, which of a route is every event. */
const EVERY = {
    release: {
        every: 'conditions.everyRelease',
        add: 'conditions.addCondition',
        write: 'conditions.writeCondition',
        help: 'conditions.expressionHelp'
    },
    event: {
        every: 'conditions.everyEvent',
        add: 'conditions.addEventCondition',
        write: 'conditions.writeEventCondition',
        help: 'conditions.eventExpressionHelp'
    }
} as const

/** The fields the project declares, under the names a condition of this scope reads them by. */
const fieldsFor = (document: unknown, scope: RowScope) =>
    scope === 'event' ? eventFields(document) : declaredFieldsOf(document)

/** The condition with what is shown of it; `moved` once it was changed elsewhere under unfinished rows. */
const read = (text: string, document: unknown, scope: RowScope) => {
    const declared = fieldsFor(document, scope)

    return { text, declared, shown: shownAsRows(text, declared, scope), moved: false }
}

/** A declaration is a set of keys and kinds, not the order the fields were written in. */
const declaration = (declared: ReturnType<typeof declaredFieldsOf>) =>
    JSON.stringify(Object.entries(declared).sort(([a], [b]) => a.localeCompare(b)))

export function When({
    project,
    when,
    document,
    problems,
    disabled,
    scope = 'release',
    help,
    onWrite,
    onUnfinished
}: {
    project: string
    when: string
    document: unknown
    /** What is wrong with the condition, with places in the expression where they are known. */
    problems: readonly Found[]
    /** The condition can be read either way, and not changed. */
    disabled: boolean
    /** A route's condition reads its event. */
    scope?: RowScope
    /** The text its `?` opens, where there is one. */
    help?: HelpTopic
    onWrite: (when: string, made: Made) => void
    /** Told whether rows are held that what is written does not say. */
    onUnfinished?: (unfinished: boolean) => void
}) {
    const { t } = useTranslation('build')
    const tabs = useId()
    const part = useRef<HTMLFieldSetElement>(null)
    const focusNext = useFocusNext()
    const declared = fieldsFor(document, scope)
    const [held, setHeld] = useState(() => read(when, document, scope))
    const form = 'form' in held.shown ? held.shown.form : undefined
    // Judge the held rows with what they were read with, until unfinished rows are settled.
    const said = form && textOfForm(form, held.declared, scope)
    const unsaved = said && 'why' in said ? said : undefined
    const changed = held.text !== when
    const fieldsChanged = declaration(held.declared) !== declaration(declared)
    // Written elsewhere since. Rows that are not finished stay, for the person to say which is to be.
    if (changed) {
        if (!held.moved && !unsaved) setHeld(read(when, document, scope))
        else if (!held.moved) setHeld({ ...held, moved: true })
    } else if (fieldsChanged && !held.moved && !unsaved) {
        setHeld(read(when, document, scope))
    }
    const { shown, moved } = held
    const [asRows, setAsRows] = useState('form' in shown)
    // It stays the box then, for a condition being typed not to turn into rows under the keys.
    if (asRows && !('form' in shown)) setAsRows(false)

    /** Takes the rows, and writes what they say where that is not `from`. */
    const apply = (next: Form, made: Made, from: string) => {
        // The rows were drawn with the declaration they are held with: never judge them with another one.
        const now = textOfForm(next, held.declared, scope)
        // While a row lacks something, the condition stays what it was.
        const text = 'text' in now ? now.text : from
        const rows = 'text' in now ? now.rows : next.rows
        setHeld({ text, declared: held.declared, shown: { form: { ...next, text, rows } }, moved: false })
        if (text !== from) onWrite(text, made)
    }
    // Nothing is written over a change made elsewhere until that has been chosen.
    const change = (next: Form, made: Made) =>
        moved ? setHeld({ ...held, shown: { form: next } }) : apply(next, made, held.text)
    /** What is chosen takes its button away: on to the first of the fields. */
    const chosen = () =>
        focusNext(() => part.current?.querySelector<HTMLElement>('[data-field], [data-add], textarea'))
    const why = moved
        ? 'draft.unfinishedChanged'
        : unsaved && (unsaved.why === 'long' ? 'draft.unfinishedLong' : 'draft.unfinishedNot')
    useUnfinished(why)
    const unfinished = !!why
    useEffect(() => onUnfinished?.(unfinished), [unfinished, onUnfinished])
    // A route's condition is under the heading of the routes.
    const Title = scope === 'event' ? 'h3' : 'h2'

    const blank = !when.trim()
    const found = !blank ? problems : none(t(asRows ? EVERY[scope].add : EVERY[scope].write))
    // Of rows, the places in the expression are not shown. Over an unfinished one, the line below says enough.
    const ofRows = moved || (blank && unsaved) ? [] : found.map(({ range, ...problem }) => problem)

    return (
        <div className="helppart" data-help={help}>
            <div className="ruleform__head">
                <div className="helphead">
                    <Title className="h">{t('conditions.when')}</Title>
                    {help && <HelpButton topic={help} name={t('conditions.when')} />}
                </div>
                <fieldset>
                    <legend className="sr-only">{t('conditions.howWrite')}</legend>
                    <div className="seg">
                        {[true, false].map((rows) => (
                            <label key={String(rows)}>
                                <input
                                    type="radio"
                                    name={tabs}
                                    checked={asRows === rows}
                                    disabled={rows && !form}
                                    aria-describedby={rows && !form ? `${tabs}-why` : undefined}
                                    onChange={() => setAsRows(rows)}
                                />
                                {t(rows ? 'conditions.asConditions' : 'conditions.asExpression')}
                            </label>
                        ))}
                    </div>
                </fieldset>
            </div>
            <fieldset className="ruleform__part" disabled={disabled} ref={part}>
                {moved && form && (
                    <Note
                        tone="care"
                        title={t('conditions.movedTitle')}
                        actions={
                            <>
                                <Button
                                    size="s"
                                    onClick={() => {
                                        chosen()
                                        apply({ ...form, text: when }, 'choice', when)
                                    }}
                                >
                                    {t('conditions.keepRows')}
                                </Button>
                                <Button
                                    size="s"
                                    variant="quiet"
                                    onClick={() => {
                                        chosen()
                                        setHeld(read(when, document, scope))
                                    }}
                                >
                                    {t('conditions.takeOther')}
                                </Button>
                            </>
                        }
                    >
                        <Trans
                            ns="build"
                            i18nKey="conditions.otherIs"
                            values={{ code: <code>{when || t('conditions.empty')}</code> }}
                        />
                    </Note>
                )}
                {asRows && form ? (
                    <>
                        {form.rows.length === 0 && (
                            <p className="soft">{t(blank ? 'conditions.noCondition' : EVERY[scope].every)}</p>
                        )}
                        <Conditions
                            project={project}
                            form={form}
                            document={document}
                            declared={held.declared}
                            scope={scope}
                            describedBy={messageIds(`${tabs}-found`, ofRows).join(' ') || undefined}
                            onEveryRelease={blank && !moved ? () => onWrite('true', 'choice') : undefined}
                            onChange={change}
                        />
                        {unsaved && (
                            <p className="fault" role="status">
                                <ErrorIcon />
                                <span>
                                    {unsaved.why === 'long'
                                        ? t('conditions.unsavedLong')
                                        : t('conditions.unsavedAt', { at: unsaved.at + 1 })}
                                </span>
                            </p>
                        )}
                        <Problems id={`${tabs}-found`} found={ofRows} />
                    </>
                ) : (
                    <ExpressionField
                        label={t('conditions.expression')}
                        context={scope === 'event' ? 'routing.when' : 'rule.when'}
                        value={when}
                        problems={found}
                        help={t(EVERY[scope].help)}
                        onChange={(value) => {
                            // Typed by the person: it may take the place of rows they had not finished.
                            setHeld(read(value, document, scope))
                            onWrite(value, 'typing')
                        }}
                    />
                )}
                {!asRows && unsaved && (
                    <p className="fault" role="status">
                        <ErrorIcon />
                        <span>{t('conditions.unsavedUnder')}</span>
                    </p>
                )}
                {/* Under the box: it comes and goes as the expression is typed. */}
                {'refused' in shown && (
                    <p className="help" id={`${tabs}-why`}>
                        {t('conditions.notRows', {
                            why: t(shown.refused, { name: shown.name ?? '' })
                        })}
                    </p>
                )}
            </fieldset>
        </div>
    )
}
