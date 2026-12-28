// SPDX-License-Identifier: Apache-2.0
// What a project's rules say of its buttons, in the order that decides between them (04 §11.1): each as a
// sentence, with what is wrong with it, and the way to reorder and delete them.

import { canonicalJson } from '@grantgate/config-model'
import { Button, ErrorIcon, PlusIcon, RulesIcon, WarnIcon } from '@grantgate/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import { useMemo, useRef, useState } from 'react'
import { Dialog } from '../dialog.tsx'
import { isItemList, keyOf, member, type Path } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import { failingNote, ruleName, ruleSentence, rulesOf } from '../rule-words.ts'
import { countsOf, type RuleHits } from '../tried.ts'
import { type Builder, useBuilder } from './configure.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { useRuleCheck } from './rule-check.ts'
import { NewRule } from './rule-new.tsx'
import { Said, UnreadableRules } from './said.tsx'

type Rule = Record<string, unknown>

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
    const navigate = useNavigate()
    const [adding, setAdding] = useState(false)
    // One test of the whole list, not one for each rule; a person who may only look is not asked for it.
    const check = useRuleCheck(builder, undefined, '', '', false, undefined, !unreadable && rules.length > 0)
    const { tried, behind, unasked, paused, again } = check
    const counts = useMemo(
        () => (canEdit && tried && !behind ? countsOf(tried) : undefined),
        [canEdit, tried, behind]
    )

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
        if (change(['rules'], next)) order.moved(keyOf(rule) as string, way, ruleName(rule), at + way + 1)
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
    const add = canEdit && !unreadable && (
        <Button variant="main" className="edits" onClick={() => setAdding(true)}>
            <PlusIcon />
            New rule
        </Button>
    )

    return (
        <div className="space-y-4">
            <div className="toolbar">
                <h1 className="title" ref={heading} tabIndex={-1}>
                    Rules
                </h1>
                {add}
            </div>
            <p className="lede">What Grant says about a button before anyone presses it.</p>
            <p className="soft">
                Read from the top: the first rule that matches and recommends decides, for each environment.
                Where its action cannot be run there, nothing is recommended.
            </p>
            {canEdit && <p className="soft phone-only">To change the rules, open this on a wider screen.</p>}
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{refused}</span>
                </p>
            )}
            {!unreadable && rules.length > 0 && (
                <div className="rules__check">
                    {unasked ? (
                        <div className="rules__status" role="status">
                            <p className="fault fault--care">
                                <WarnIcon />
                                <span>{unasked}</span>
                            </p>
                            {canEdit && !paused && (
                                <Button size="s" onClick={again}>
                                    Check again
                                </Button>
                            )}
                        </div>
                    ) : canEdit && behind ? (
                        <p className="soft" role="status">
                            Trying the latest changes…
                        </p>
                    ) : counts && tried && tried.releases.length === 0 ? (
                        <p className="soft">No releases of the kinds these rules look at yet.</p>
                    ) : null}
                </div>
            )}
            {unreadable ? (
                <UnreadableRules />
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
                    {add}
                </div>
            ) : (
                <ol className="rulerows" ref={list}>
                    {rules.map((rule, at) => {
                        const key = keyOf(rule) as string
                        const hits = counts?.get(key)
                        const words = hits && hits.total > 0 ? hitsWords(hits) : undefined

                        return (
                            <li key={key} data-key={key} className="rulerow">
                                {canEdit && (
                                    <OrderButtons
                                        name={ruleName(rule)}
                                        first={at === 0}
                                        last={at === rules.length - 1}
                                        onMove={(way) => move(at, way)}
                                    />
                                )}
                                <What
                                    builder={builder}
                                    rule={rule}
                                    twin={rules.some((each) => keyOf(each) !== key && each.id === rule.id)}
                                />
                                {canEdit && (
                                    <p className="rulerow__hits soft" aria-hidden={words ? undefined : true}>
                                        {words}
                                    </p>
                                )}
                                {canEdit && (
                                    <span className="rulerow__do edits">
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            data-delete
                                            aria-label={`Delete ${ruleName(rule)}`}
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
            {counts &&
                tried?.warnings.map((warning) => (
                    <p key={warning} className="soft">
                        {warning}
                    </p>
                ))}
            {order.status}
            {adding && !unreadable && (
                <NewRule
                    builder={builder}
                    onClose={() => setAdding(false)}
                    onMade={(id) => {
                        // Closed first, so that a second press of Create has nothing to land on.
                        setAdding(false)
                        void navigate({
                            to: '/projects/$project/configure/rules/$rule',
                            params: { project, rule: id }
                        })
                    }}
                />
            )}
            {doomed && (
                <Dialog
                    title={`Delete “${ruleName(doomed)}”?`}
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

/** What its matches of the latest releases say, and where it could not be judged. */
function hitsWords({ recommends, total, matched, recommended, notJudged }: RuleHits) {
    const releases = total === 1 ? 'release' : 'releases'
    const counted = recommends
        ? `Recommends on ${recommended} of the last ${total} ${releases}${matched > recommended ? `; matches ${matched}` : ''}`
        : `Matches ${matched} of the last ${total} ${releases}`

    return notJudged > 0 ? `${counted}; not judged on ${notJudged}` : counted
}

/** New or changed beside what is published; nothing where nothing was published yet. */
function changeOf(rule: Rule, published: unknown) {
    if (published === undefined) return null

    const was = rulesOf(published).find((each) => member(each, 'id') === member(rule, 'id'))
    if (!was) return 'New'

    return canonicalJson(was) === canonicalJson(rule) ? null : 'Changed'
}

/** Its name, what differs or is wrong, what it says, and the reason people are given. */
function What({ builder, rule, twin }: { builder: Builder; rule: Rule; twin: boolean }) {
    const found = issuesAt(builder.issues, ['rules', { key: keyOf(rule) as string }])
    const errors = found.filter((issue) => issue.severity === 'error').length
    const warnings = found.length - errors
    const change = changeOf(rule, builder.published)
    const reason = member(rule, 'reason')
    const also = failingNote(rule, builder.document)

    return (
        <div className="rulerow__what">
            <div className="rulerow__name">
                <h2 className="h">
                    {typeof rule.id === 'string' && rule.id !== '' ? (
                        <Link
                            to="/projects/$project/configure/rules/$rule"
                            params={{ project: builder.project, rule: rule.id }}
                            // Two of one id, as a merge may leave: the key says which was pressed.
                            search={twin ? { at: keyOf(rule) } : {}}
                        >
                            {ruleName(rule)}
                        </Link>
                    ) : (
                        ruleName(rule)
                    )}
                </h2>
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
                <Said parts={ruleSentence(builder.document, rule)} />
            </p>
            {also && <p className="rulerow__also">{also}</p>}
            {typeof reason === 'string' && reason !== '' && <p className="rulerow__reason">“{reason}”</p>}
        </div>
    )
}
