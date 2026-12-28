// SPDX-License-Identifier: Apache-2.0
// The rules that name an action, on its page: each as its sentence, leading to where it is changed, and the way
// to a new rule with the action already in it.

import { Button, PlusIcon, WarnIcon } from '@grantgate/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { capital, rulesOfAction } from '../action-facts.ts'
import { isItemList, keyOf, member } from '../draft-document.ts'
import { failingNote, OUTCOMES, ruleName, ruleSentence, rulesOf } from '../rule-words.ts'
import type { SectionForm } from './action-basics.tsx'
import { useBuilder } from './configure.tsx'
import { Labelled } from './labelled.tsx'
import { NewRule } from './rule-new.tsx'
import { Said, UnreadableRules } from './said.tsx'

export function RulesSection({ action, document, canEdit }: SectionForm) {
    const builder = useBuilder()
    const { project } = builder
    const navigate = useNavigate()
    // Kept here, and the dialog too, so that what is typed stays while editing is held.
    const [outcome, setOutcome] = useState('recommend')
    const [adding, setAdding] = useState(false)
    const written = member(document, 'rules')
    // Written as something else, on the JSON page: not to be shown as no rules.
    if (written !== undefined && !isItemList(written)) return <UnreadableRules />

    // A rule names an action by its id, which the page of one has: it is reached by it.
    const id = String(action.id ?? '')
    const all = rulesOf(document)
    const { naming, unread } = rulesOfAction(document, id)

    return (
        <div className="space-y-4">
            {naming.length === 0 ? (
                !unread && <p>No rule names this action.</p>
            ) : (
                <ul className="rulerows">
                    {naming.map((rule) => {
                        const key = keyOf(rule) as string
                        const also = failingNote(rule, document)
                        // Two of one id, as a merge may leave: the key says which was pressed.
                        const twin = all.some((each) => keyOf(each) !== key && each.id === rule.id)

                        return (
                            <li key={key} className="rulerow">
                                <div className="rulerow__what">
                                    <div className="rulerow__name">
                                        <h3 className="h">
                                            {typeof rule.id === 'string' && rule.id !== '' ? (
                                                <Link
                                                    to="/projects/$project/configure/rules/$rule"
                                                    params={{ project, rule: rule.id }}
                                                    search={twin ? { at: key } : {}}
                                                >
                                                    {ruleName(rule)}
                                                </Link>
                                            ) : (
                                                ruleName(rule)
                                            )}
                                        </h3>
                                    </div>
                                    <p className="rulerow__says">
                                        <Said parts={ruleSentence(document, rule)} />
                                    </p>
                                    {also && <p className="rulerow__also">{also}</p>}
                                </div>
                            </li>
                        )
                    })}
                </ul>
            )}
            {unread > 0 && (
                <p className="fault fault--care">
                    <WarnIcon />
                    <span>
                        {unreadWords(unread, naming.length > 0)} The{' '}
                        <Link
                            to="/projects/$project/configure/rules"
                            params={{ project }}
                            className="underline"
                        >
                            Rules page
                        </Link>{' '}
                        shows which.
                    </span>
                </p>
            )}
            {canEdit && id && (
                <div className="actform edits">
                    <Labelled label="What a new rule does">
                        {(tied) => (
                            <select
                                {...tied}
                                className="input"
                                value={outcome}
                                onChange={(event) => setOutcome(event.target.value)}
                            >
                                {OUTCOMES.map(([value, words]) => (
                                    <option key={value} value={value}>
                                        {capital(words)} this action
                                    </option>
                                ))}
                            </select>
                        )}
                    </Labelled>
                    <div>
                        <Button onClick={() => setAdding(true)}>
                            <PlusIcon />
                            Add a rule for this action
                        </Button>
                    </div>
                </div>
            )}
            {/* Outside what a narrow screen leaves out: hidden, it would leave the page taking nothing. */}
            {adding && (
                <NewRule
                    builder={builder}
                    // One action is recommended; the rest each take a list of them.
                    then={{ [outcome]: outcome === 'recommend' ? id : [id] }}
                    onClose={() => setAdding(false)}
                    onMade={(rule) => {
                        // Closed first, so that a second press of Create has nothing to land on.
                        setAdding(false)
                        void navigate({
                            to: '/projects/$project/configure/rules/$rule',
                            params: { project, rule }
                        })
                    }}
                />
            )}
        </div>
    )
}

/** That rules whose outcomes cannot be read may name the action; `more`: beside some that do. */
function unreadWords(count: number, more: boolean) {
    const rules = `${count}${more ? ' more' : ''} ${count === 1 ? 'rule does' : 'rules do'}`
    const they = count === 1 ? 'it' : 'they'

    return `What ${rules} cannot be read, so ${they} may name this action${more ? ' too' : ''}.`
}
