// SPDX-License-Identifier: Apache-2.0
// What a project's rules say of its buttons, in the order that decides between them (04 §11.1): each as a
// sentence, with what is wrong with it, and the way to reorder and delete them.

import { canonicalJson } from '@grantgate/config-model'
import { Button, ErrorIcon, RulesIcon, WarnIcon } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { Fragment, useRef, useState } from 'react'
import { Dialog } from '../dialog.tsx'
import { isItemList, keyOf, member, type Path } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import { failingNote, ruleSentence } from '../rule-words.ts'
import { type Builder, useBuilder } from './configure.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'

type Rule = Record<string, unknown>

const rulesOf = (document: unknown): Rule[] => {
    const rules = member(document, 'rules')

    return isItemList(rules) ? rules : []
}

const nameOf = (rule: Rule) => String(member(rule, 'name') || member(rule, 'id') || 'Without a name')

export function ProjectRules() {
    const builder = useBuilder()
    const { project, document: draft, canEdit, edit } = builder
    const rules = rulesOf(draft)
    // Written as something else, on the JSON page: not to be shown as no rules.
    const written = member(draft, 'rules')
    const unreadable = written !== undefined && !isItemList(written)
    const [removing, setRemoving] = useState<string | null>(null)
    const [refused, setRefused] = useState<string | undefined>()
    const list = useRef<HTMLOListElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const order = useOrder(list)

    /** Whether the draft took it. */
    const change = (path: Path, value: unknown) => {
        const no = edit(path, value, 'choice')
        setRefused(no)

        return !no
    }
    const move = (at: number, way: -1 | 1) => {
        const next = [...rules]
        const [rule, other] = [next[at] as Rule, next[at + way] as Rule]
        next[at] = other
        next[at + way] = rule
        if (change(['rules'], next)) order.moved(keyOf(rule) as string, way, nameOf(rule), at + way + 1)
    }
    const remove = (key: string) => {
        const at = rules.findIndex((rule) => keyOf(rule) === key)
        // The delete button that is in its place then, or in the last one's; the heading where none is left.
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-delete]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? heading.current
        })
        change(['rules', { key }], undefined)
    }
    const doomed = rules.find((rule) => keyOf(rule) === removing)

    return (
        <div className="space-y-4">
            <div className="toolbar">
                <h1 className="title" ref={heading} tabIndex={-1}>
                    Rules
                </h1>
            </div>
            <p className="lede">What Grant says about a button before anyone presses it.</p>
            <p className="soft">
                Read from the top: the first rule that matches and recommends decides, for each environment.
                Where its action cannot be run there, nothing is recommended.
            </p>
            {canEdit && (
                <p className="soft">
                    A rule is written{' '}
                    <Link to="/projects/$project" params={{ project }} className="underline">
                        in the JSON of the configuration
                    </Link>
                    .
                </p>
            )}
            {canEdit && <p className="soft phone-only">To change the rules, open this on a wider screen.</p>}
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{refused}</span>
                </p>
            )}
            {unreadable ? (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>
                        The rules in the draft are not a list the builder can show. Correct them in the JSON
                        of the configuration.
                    </span>
                </p>
            ) : rules.length === 0 ? (
                <div className="empty">
                    <span className="empty__line" aria-hidden="true">
                        <RulesIcon />
                    </span>
                    <h2 className="h">No rule yet</h2>
                    <p>
                        Without rules every button is offered the same way. A rule can say which one to press
                        for this release, warn about one, or hold one back.
                    </p>
                </div>
            ) : (
                <ol className="rulerows" ref={list}>
                    {rules.map((rule, at) => {
                        const key = keyOf(rule) as string

                        return (
                            <li key={key} data-key={key} className="rulerow">
                                {canEdit && (
                                    <OrderButtons
                                        name={nameOf(rule)}
                                        first={at === 0}
                                        last={at === rules.length - 1}
                                        onMove={(way) => move(at, way)}
                                    />
                                )}
                                <What builder={builder} rule={rule} />
                                {canEdit && (
                                    <span className="rulerow__do edits">
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            data-delete
                                            aria-label={`Delete ${nameOf(rule)}`}
                                            onClick={() => setRemoving(key)}
                                        >
                                            Delete
                                        </Button>
                                    </span>
                                )}
                            </li>
                        )
                    })}
                </ol>
            )}
            {order.status}
            {doomed && (
                <Dialog
                    title={`Delete “${nameOf(doomed)}”?`}
                    onClose={() => setRemoving(null)}
                    actions={
                        <>
                            <Button onClick={() => setRemoving(null)}>Cancel</Button>
                            <Button
                                variant="danger-main"
                                disabled={!canEdit}
                                onClick={() => {
                                    setRemoving(null)
                                    remove(removing as string)
                                }}
                            >
                                Delete
                            </Button>
                        </>
                    }
                >
                    <p>It goes from the draft, and stops applying to releases once that is published.</p>
                </Dialog>
            )}
        </div>
    )
}

/** New or changed beside what is published; nothing where nothing was published yet. */
function changeOf(rule: Rule, published: unknown) {
    if (published === undefined) return null

    const was = rulesOf(published).find((each) => member(each, 'id') === member(rule, 'id'))
    if (!was) return 'New'

    return canonicalJson(was) === canonicalJson(rule) ? null : 'Changed'
}

/** Its name, what differs or is wrong, what it says, and the reason people are given. */
function What({ builder, rule }: { builder: Builder; rule: Rule }) {
    const found = issuesAt(builder.issues, ['rules', { key: keyOf(rule) as string }])
    const errors = found.filter((issue) => issue.severity === 'error').length
    const warnings = found.length - errors
    const change = changeOf(rule, builder.published)
    const reason = member(rule, 'reason')
    const also = failingNote(rule)

    return (
        <div className="rulerow__what">
            <div className="rulerow__name">
                <h2 className="h">{nameOf(rule)}</h2>
                {change && <span className="chip chip--off">{change}</span>}
                {errors > 0 && (
                    <span className="fault">
                        <ErrorIcon />
                        <span>{errors} to fix</span>
                    </span>
                )}
                {warnings > 0 && (
                    <span className="rulerow__care">
                        <WarnIcon />
                        {warnings} {warnings === 1 ? 'warning' : 'warnings'}
                    </span>
                )}
            </div>
            <p className="rulerow__says">
                {ruleSentence(builder.document, rule).map((part, at) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one sentence, in their order
                    <Fragment key={at}>
                        {typeof part === 'string' ? (
                            part
                        ) : 'name' in part ? (
                            <b>{part.name}</b>
                        ) : (
                            <code>{part.code}</code>
                        )}
                    </Fragment>
                ))}
            </p>
            {also && <p className="rulerow__also">{also}</p>}
            {typeof reason === 'string' && reason !== '' && <p className="rulerow__reason">“{reason}”</p>}
        </div>
    )
}
