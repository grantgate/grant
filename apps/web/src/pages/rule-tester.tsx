// SPDX-License-Identifier: Apache-2.0
// "Tried on your releases" (04 §11.2): what the rule being written does to the buttons of the latest
// releases, as the server judges it, and which rule has its way where two recommend.

import { ApprovalsIcon, CloseIcon, LockIcon, Note, StarIcon, WarnIcon } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { useId, useMemo } from 'react'
import { type Mark, type Table, tableOf } from '../tried.ts'
import type { RuleCheck } from './rule-check.ts'

const MARKS: Record<Mark, { words: string; Icon: typeof StarIcon; tone?: 'good' | 'care' }> = {
    recommended: { words: 'Recommended', Icon: StarIcon, tone: 'good' },
    passed: { words: 'Not recommended', Icon: CloseIcon },
    warn: { words: 'Warned', Icon: WarnIcon, tone: 'care' },
    disable: { words: 'Held back', Icon: LockIcon, tone: 'care' },
    hide: { words: 'Hidden', Icon: CloseIcon, tone: 'care' },
    approval: { words: 'Needs approval', Icon: ApprovalsIcon }
}

/** Why changes are not being tried: a box has the focus, or none can be made here. */
export type Held = 'typing' | 'locked'

const HELD: Record<Held, string> = {
    typing: 'The changes are tried once you leave the box.',
    // Also for a moment, while a review is prepared or the draft is dropped: the words claim no more.
    locked: 'The latest changes are not tried while the rule cannot be changed.'
}

/** Of a button the rule cannot be said to do anything to. */
const STATES = { absent: 'Not offered', untried: 'Not tried', unjudged: 'Not judged' }

export function RuleTester({
    project,
    ruleKey,
    check,
    held,
    unready
}: {
    project: string
    ruleKey: string
    check: RuleCheck & { behind: boolean }
    held?: Held | undefined
    /** The condition is blank or has a mistake: there is nothing to try. */
    unready: boolean
}) {
    const id = useId()
    const { tried, behind, unasked } = check
    const table = useMemo(() => tried && tableOf(tried, ruleKey), [tried, ruleKey])

    return (
        <section className="tester" aria-labelledby={id}>
            <h2 className="h" id={id}>
                Tried on your releases
            </h2>
            {unready ? (
                <p className="soft">Nothing to show until the condition reads.</p>
            ) : !table ? (
                <p className="soft">
                    {unasked ? 'The releases could not be tried.' : held ? HELD[held] : 'Trying…'}
                </p>
            ) : (
                <>
                    {behind && (
                        <p className="soft" role="status">
                            {unasked
                                ? 'As last tried, before the latest changes.'
                                : held
                                  ? HELD[held]
                                  : 'Trying the changes…'}
                        </p>
                    )}
                    {tried?.warnings.map((warning) => (
                        <p key={warning} className="soft">
                            {warning}
                        </p>
                    ))}
                    <Tried project={project} table={table} />
                </>
            )}
        </section>
    )
}

function Tried({ project, table: { actions, rows, clash } }: { project: string; table: Table }) {
    return (
        <>
            {clash && (
                <Note
                    tone="care"
                    title={`Two rules recommend something for ${clash.tag}`}
                    actions={
                        <Link
                            to="/projects/$project/configure/rules"
                            params={{ project }}
                            className="underline"
                        >
                            Change their order
                        </Link>
                    }
                >
                    This one says {clash.mine}. “{clash.rule}” says {clash.theirs}. The higher one wins, and
                    that is {clash.mineWins ? 'this one' : `“${clash.rule}”`}.
                </Note>
            )}
            {rows.length === 0 ? (
                <p className="soft">There is no release of the kinds this rule looks at yet.</p>
            ) : (
                <>
                    {actions.length === 0 && (
                        <p className="soft">This rule does nothing to a button yet: choose it under Then.</p>
                    )}
                    <div className="tester__scroll">
                        <table className="ledger">
                            <thead>
                                <tr>
                                    <th scope="col">Release</th>
                                    {actions.map((action) => (
                                        <th key={action.id} scope="col">
                                            {action.name}
                                        </th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {rows.map((row, at) => (
                                    // biome-ignore lint/suspicious/noArrayIndexKey: two types may have one tag
                                    <tr key={`${at}-${row.tag}`}>
                                        <th scope="row">
                                            <span className="tester__tag">{row.tag}</span>
                                            {[row.type, ...row.why, ...row.elsewhere].map(
                                                (line) =>
                                                    line && (
                                                        <span key={line} className="ledger__under">
                                                            {line}
                                                        </span>
                                                    )
                                            )}
                                        </th>
                                        {row.cells.map((cell, column) => (
                                            <td key={actions[column]?.id} data-label={actions[column]?.name}>
                                                {cell.map(({ marks, state, places }) => (
                                                    <span key={places ?? ''} className="tester__cell">
                                                        {state ? (
                                                            <span className="soft">{STATES[state]}</span>
                                                        ) : (
                                                            <Marks marks={marks} />
                                                        )}
                                                        {places && <span className="soft">in {places}</span>}
                                                    </span>
                                                ))}
                                            </td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </>
            )}
            <p className="help">
                Decided by the code the server uses, so what you see here is what happens there. “As usual”
                leaves the button to the other rules.
            </p>
        </>
    )
}

function Marks({ marks }: { marks: Mark[] }) {
    if (!marks.length) return <span className="soft">As usual</span>

    return marks.map((mark) => {
        const { words, Icon, tone } = MARKS[mark]

        return (
            <span key={mark} className={tone ? `outcome outcome--${tone}` : 'outcome'}>
                <Icon />
                {words}
            </span>
        )
    })
}
