// SPDX-License-Identifier: Apache-2.0
// Basics (04 §10.2): what the button says and how it looks, and the id it is known by.

import { ACTION_STYLES } from '@grantgate/config-model'
import { useId } from 'react'
import { actionsOf } from '../action-facts.ts'
import { idHeld, idProblem } from '../action-id.ts'
import { member, type Path, type Step } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { IdField } from './id-field.tsx'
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
    found: (path: Path) => Located[]
    /** Writes `value` at the field of the action named by `path`. */
    put: (path: Path, value: unknown, kind?: 'typing' | 'choice') => void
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

/** The fields here that say what is wrong with them. */
const SAYS = ['label', 'id', 'description']

export function saidByBasics(path: readonly Step[]) {
    return path.length === 1 && SAYS.includes(String(path[0]))
}

export function Basics({ action, document, published, canEdit, found, put }: SectionForm) {
    const styles = useId()
    const style = String(action.style ?? 'default')

    return (
        <fieldset className="actform edits" disabled={!canEdit}>
            <Labelled label="What the button says" found={found(['label'])}>
                {(tied) => (
                    <input
                        {...tied}
                        className="input"
                        value={String(action.label ?? '')}
                        maxLength={60}
                        onChange={(event) => put(['label'], event.target.value)}
                    />
                )}
            </Labelled>
            <IdField
                id={String(action.id ?? '')}
                held={idHeld(action, document, published)}
                help="Runs and rules refer to it, and it stays once published."
                found={found(['id'])}
                problemOf={(typed) => idProblem(typed, action, document, published)}
                write={(typed) => put(['id'], typed, 'choice')}
            />
            <Labelled label="Description" help="More about what it does." found={found(['description'])}>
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
