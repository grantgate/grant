// SPDX-License-Identifier: Apache-2.0
// When a rule holds: as rows where the condition can be shown as them, and as the expression it is. Only the
// expression is kept.

import { Button, ErrorIcon, Note } from '@grantgate/ui'
import { useId, useRef, useState } from 'react'
import { declaredFieldsOf } from '../release-fields.ts'
import { type Form, shownAsRows, textOfForm } from '../rows-form.ts'
import { Conditions, type Made } from './conditions.tsx'
import { useUnfinished } from './configure.tsx'
import { ExpressionField } from './expression-field.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { coded, type Found, messageIds, Problems } from './problems.tsx'

/** The shape of a configuration allows no condition at all, and the server's words for it say little. */
const none = (message: string): Found[] => [{ code: 'condition.empty', severity: 'error', message }]

/** The condition with what is shown of it; `moved` once it was changed elsewhere under unfinished rows. */
const read = (text: string, document: unknown) => {
    const declared = declaredFieldsOf(document)

    return { text, declared, shown: shownAsRows(text, declared), moved: false }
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
    onWrite
}: {
    project: string
    when: string
    document: unknown
    /** What is wrong with the condition, with places in the expression where they are known. */
    problems: readonly Found[]
    /** The condition can be read either way, and not changed. */
    disabled: boolean
    onWrite: (when: string, made: Made) => void
}) {
    const tabs = useId()
    const part = useRef<HTMLFieldSetElement>(null)
    const focusNext = useFocusNext()
    const declared = declaredFieldsOf(document)
    const [held, setHeld] = useState(() => read(when, document))
    const form = 'form' in held.shown ? held.shown.form : undefined
    // Judge the held rows with what they were read with, until unfinished rows are settled.
    const said = form && textOfForm(form, held.declared)
    const unsaved = said && 'why' in said ? said : undefined
    const changed = held.text !== when
    const fieldsChanged = declaration(held.declared) !== declaration(declared)
    // Written elsewhere since. Rows that are not finished stay, for the person to say which is to be.
    if (changed) {
        if (!held.moved && !unsaved) setHeld(read(when, document))
        else if (!held.moved) setHeld({ ...held, moved: true })
    } else if (fieldsChanged && !held.moved && !unsaved) {
        setHeld(read(when, document))
    }
    const { shown, moved } = held
    const [asRows, setAsRows] = useState('form' in shown)
    // It stays the box then, for a condition being typed not to turn into rows under the keys.
    if (asRows && !('form' in shown)) setAsRows(false)

    /** Takes the rows, and writes what they say where that is not `from`. */
    const apply = (next: Form, made: Made, from: string) => {
        // The rows were drawn with the declaration they are held with: never judge them with another one.
        const now = textOfForm(next, held.declared)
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
    useUnfinished(
        moved
            ? 'a condition was changed elsewhere'
            : unsaved && (unsaved.why === 'long' ? 'a condition is too long' : 'a condition is not finished')
    )

    const blank = !when.trim()
    const found = !blank
        ? problems
        : none(
              asRows
                  ? 'Add a condition, or choose every release.'
                  : 'Write the condition, or `true` for every release.'
          )
    // Of rows, the places in the expression are not shown. Over an unfinished one, the line below says enough.
    const ofRows = moved || (blank && unsaved) ? [] : found.map(({ range, ...problem }) => problem)

    return (
        <>
            <div className="ruleform__head">
                <h2 className="h">When</h2>
                <fieldset>
                    <legend className="sr-only">How to write the condition</legend>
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
                                {rows ? 'Conditions' : 'Expression'}
                            </label>
                        ))}
                    </div>
                </fieldset>
            </div>
            <fieldset className="ruleform__part" disabled={disabled} ref={part}>
                {moved && form && (
                    <Note
                        tone="care"
                        title="This condition was changed elsewhere since"
                        actions={
                            <>
                                <Button
                                    size="s"
                                    onClick={() => {
                                        chosen()
                                        apply({ ...form, text: when }, 'choice', when)
                                    }}
                                >
                                    Keep these rows
                                </Button>
                                <Button
                                    size="s"
                                    variant="quiet"
                                    onClick={() => {
                                        chosen()
                                        setHeld(read(when, document))
                                    }}
                                >
                                    Take the other condition
                                </Button>
                            </>
                        }
                    >
                        The other is <code>{when || 'empty'}</code>
                    </Note>
                )}
                {asRows && form ? (
                    <>
                        {form.rows.length === 0 && (
                            <p className="soft">
                                {blank
                                    ? 'No condition yet.'
                                    : 'Every release: the rule holds for all of them.'}
                            </p>
                        )}
                        <Conditions
                            project={project}
                            form={form}
                            document={document}
                            declared={held.declared}
                            describedBy={messageIds(`${tabs}-found`, ofRows).join(' ') || undefined}
                            onEveryRelease={blank && !moved ? () => onWrite('true', 'choice') : undefined}
                            onChange={change}
                        />
                        {unsaved && (
                            <p className="fault" role="status">
                                <ErrorIcon />
                                <span>
                                    {unsaved.why === 'long'
                                        ? 'Not saved: it is too long. Remove a condition.'
                                        : `Not saved: finish condition ${unsaved.at + 1} first.`}
                                </span>
                            </p>
                        )}
                        <Problems id={`${tabs}-found`} found={ofRows} />
                    </>
                ) : (
                    <ExpressionField
                        label="Expression"
                        context="rule.when"
                        value={when}
                        problems={found}
                        help="Such as release.version.patch == 0. Write true for every release."
                        onChange={(value) => {
                            // Typed by the person: it may take the place of rows they had not finished.
                            setHeld(read(value, document))
                            onWrite(value, 'typing')
                        }}
                    />
                )}
                {!asRows && unsaved && (
                    <p className="fault" role="status">
                        <ErrorIcon />
                        <span>Not saved: what was changed under Conditions is not finished.</span>
                    </p>
                )}
                {/* Under the box: it comes and goes as the expression is typed. */}
                {'refused' in shown && (
                    <p className="help" id={`${tabs}-why`}>
                        Not shown as conditions. {coded(shown.refused)}
                    </p>
                )}
            </fieldset>
        </>
    )
}
