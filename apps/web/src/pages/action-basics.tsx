// SPDX-License-Identifier: Apache-2.0
// Basics (04 §10.2): what the button says and how it looks, and the id it is known by.

import { ACTION_STYLES } from '@grantgate/config-model'
import { Field } from '@grantgate/ui'
import { useEffect, useId, useState } from 'react'
import { actionsOf } from '../action-facts.ts'
import { idHeld, idProblem } from '../action-id.ts'
import { member } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { Labelled } from './labelled.tsx'

type Action = Record<string, unknown>

const STYLE_NAMES: Record<(typeof ACTION_STYLES)[number], string> = {
    primary: 'Main',
    default: 'Plain',
    danger: 'Danger'
}

export interface SectionForm {
    action: Action
    document: unknown
    published: unknown
    canEdit: boolean
    /** What is wrong at the field of the action named by `path`. */
    found: (path: readonly string[]) => Located[]
    /** Writes `value` at the field of the action named by `path`. */
    put: (path: readonly string[], value: unknown, kind?: 'typing' | 'choice') => void
}

/**
 * What an emptied field is written as: nothing at all, unless the published action has it there and empty, so
 * that a field filled and emptied again leaves nothing changed.
 */
export function emptied(action: Action, published: unknown, path: readonly string[]) {
    const live: unknown = actionsOf(published).find((each) => each.id === action.id)
    const was = path.reduce(member, live)

    return was === '' || was === null ? was : undefined
}

export function Basics({ action, document, published, canEdit, put }: SectionForm) {
    const styles = useId()
    const style = String(action.style ?? 'default')

    return (
        <fieldset className="actform edits" disabled={!canEdit}>
            <Field
                label="What the button says"
                value={String(action.label ?? '')}
                maxLength={60}
                onChange={(event) => put(['label'], event.target.value)}
            />
            <IdField action={action} document={document} published={published} put={put} />
            <Labelled label="Description" help="More about what it does.">
                {(tied) => (
                    <textarea
                        {...tied}
                        className="input"
                        rows={2}
                        maxLength={300}
                        value={String(action.description ?? '')}
                        onChange={(event) =>
                            put(
                                ['description'],
                                event.target.value || emptied(action, published, ['description'])
                            )
                        }
                    />
                )}
            </Labelled>
            <fieldset className="control">
                <legend className="label">Style</legend>
                <div className="choices">
                    {ACTION_STYLES.map((each) => (
                        <label key={each} className="check">
                            <input
                                type="radio"
                                name={styles}
                                checked={style === each}
                                onChange={() => put(['style'], each, 'choice')}
                            />
                            {STYLE_NAMES[each]}
                        </label>
                    ))}
                </div>
                <p className="help">A rule that recommends the action shows it as the main button.</p>
            </fieldset>
        </fieldset>
    )
}

/** Written when it is left, as what is half typed is no id to know the action by. */
function IdField({ action, document, published, put }: Omit<SectionForm, 'canEdit' | 'found'>) {
    const id = String(action.id ?? '')
    const [typed, setTyped] = useState(id)
    useEffect(() => setTyped(id), [id])
    const held = idHeld(action, document, published)
    // Something may come to name it while another is half typed: the field says what the action has.
    if (held && typed !== id) setTyped(id)
    const problem = typed === id ? undefined : idProblem(typed, action, document, published)
    const write = () => {
        if (typed !== id && !problem && !held) put(['id'], typed, 'choice')
    }

    return (
        <Field
            label="ID"
            value={typed}
            readOnly={held !== undefined}
            spellCheck={false}
            hint={held ?? 'Runs and rules refer to it, and it stays once published.'}
            error={problem}
            onChange={(event) => setTyped(event.target.value)}
            onBlur={write}
            onKeyDown={(event) => event.key === 'Enter' && write()}
        />
    )
}
