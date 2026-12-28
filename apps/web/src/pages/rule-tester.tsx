// SPDX-License-Identifier: Apache-2.0
// "Tried on your releases" (04 §11.2): what the rule being written does to the buttons of the latest
// releases, as the server judges it, and which rule has its way where two recommend.

import { ApprovalsIcon, CloseIcon, ErrorIcon, LockIcon, Note, StarIcon, WarnIcon } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useId, useMemo, useState } from 'react'
import type { TriedTag } from '../api.ts'
import { type Mark, type Table, type Tried, type TriedRow, tableOf } from '../tried.ts'
import type { CheckView } from './rule-check.ts'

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

type Kind = { id: string; name: string }

/** Of a button the rule cannot be said to do anything to. */
const STATES = { absent: 'Not offered', untried: 'Not tried', unjudged: 'Not judged' }

export function RuleTester({
    project,
    ruleKey,
    check,
    held,
    unready,
    kinds,
    sample,
    onTry,
    onAgain
}: {
    project: string
    ruleKey: string
    check: CheckView
    held?: Held | undefined
    /** The condition is blank or has a mistake: there is nothing to try. */
    unready: boolean
    /** The kinds of release there are, to name one for a typed tag. */
    kinds: readonly Kind[]
    sample: TriedTag | undefined
    onTry: (sample: TriedTag | undefined) => void
    /** Tries the tag that is there once more. */
    onAgain: () => void
}) {
    const id = useId()
    const { tried, behind, unasked, waiting = false, paused, tagCurrent } = check
    const table = useMemo(() => tried && tableOf(tried, ruleKey), [tried, ruleKey])
    const [tag, setTag] = useState(sample?.tag ?? '')
    const [chosen, setChosen] = useState(sample?.type ?? '')
    // A kind that was taken out of the draft is not asked for any more.
    const kind = kinds.some((each) => each.id === chosen) ? chosen : ''
    const live = tag.trim() ? { tag: tag.trim(), ...(kind && { type: kind }) } : undefined
    const edited = live?.tag !== sample?.tag || live?.type !== sample?.type
    // A warning of the document or a clash of a real release is not of a tag: it stays while a tag is typed.
    const sampleMatches =
        tried?.sample === undefined || (live?.tag === tried.sample.tag && live?.type === tried.sample.type)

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
                    {sampleMatches &&
                        tried?.warnings.map((warning) => (
                            <p key={warning} className="soft">
                                {warning}
                            </p>
                        ))}
                    <Releases project={project} table={table} showClash={sampleMatches}>
                        <TryRow
                            kinds={kinds}
                            tag={tag}
                            setTag={setTag}
                            kind={kind}
                            setKind={setChosen}
                            sample={sample}
                            edited={edited}
                            settled={tagCurrent}
                            paused={paused}
                            onTry={onTry}
                            onAgain={onAgain}
                            disabled={held === 'locked'}
                            actions={table.actions}
                            tried={tried}
                            row={table.rows.find((row) => row.sample)}
                            waiting={waiting}
                        />
                    </Releases>
                </>
            )}
        </section>
    )
}

function Releases({
    project,
    table: { actions, rows, clash },
    showClash,
    children
}: {
    project: string
    table: Table
    /** The clash of an earlier tag is not said of this one. */
    showClash: boolean
    /** The row for a tag typed by hand, after those of the releases. */
    children: ReactNode
}) {
    const released = rows.filter((row) => !row.sample)

    return (
        <>
            {clash && showClash && (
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
            {released.length === 0 && (
                <p className="soft">There is no release of the kinds this rule looks at yet.</p>
            )}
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
                        {released.map((row, at) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: two types may have one tag
                            <tr key={`${at}-${row.tag}`}>
                                <th scope="row">
                                    <span className="tester__tag">{row.tag}</span>
                                    <Lines row={row} />
                                </th>
                                <Cells actions={actions} row={row} />
                            </tr>
                        ))}
                        {children}
                    </tbody>
                </table>
            </div>
            <p className="help">
                Decided by the code the server uses, so what you see here is what happens there. “As usual”
                leaves the button to the other rules.
            </p>
        </>
    )
}

/** Under a tag: its kind, why the rule says nothing of it, and what else is recommended. */
const Lines = ({ row }: { row: TriedRow }) =>
    [row.type, ...row.why, ...row.elsewhere].map(
        (line) =>
            line && (
                <span key={line} className="ledger__under">
                    {line}
                </span>
            )
    )

/** What the rule does to each button of a release; nothing where there is no release to say it of. */
const Cells = ({ actions, row }: { actions: Table['actions']; row: TriedRow | undefined }) =>
    actions.map((action, column) => (
        <td key={action.id} data-label={row && action.name}>
            {row?.cells[column]?.map(({ marks, state, places }) => (
                <span key={places ?? ''} className="tester__cell">
                    {state ? <span className="soft">{STATES[state]}</span> : <Marks marks={marks} />}
                    {places && <span className="soft">in {places}</span>}
                </span>
            ))}
        </td>
    ))

/** A tag typed by hand, tried once its box is left or Enter is pressed. */
function TryRow({
    kinds,
    tag,
    setTag,
    kind,
    setKind,
    sample,
    edited,
    settled,
    paused,
    onTry,
    onAgain,
    disabled,
    actions,
    tried,
    row,
    waiting
}: {
    kinds: readonly Kind[]
    tag: string
    setTag: (tag: string) => void
    kind: string
    setKind: (kind: string) => void
    sample: TriedTag | undefined
    edited: boolean
    settled: boolean
    paused: boolean
    onTry: (sample: TriedTag | undefined) => void
    onAgain: () => void
    disabled: boolean
    actions: Table['actions']
    tried: Tried | undefined
    /** The row of the tag last asked about. */
    row: TriedRow | undefined
    /** A request for this tag is due or on its way. */
    waiting: boolean
}) {
    const id = useId()
    const current = !edited && settled
    const refused = current ? tried?.refused : undefined
    const give = (nextKind: string) => {
        const next = tag.trim() ? { tag: tag.trim(), ...(nextKind && { type: nextKind }) } : undefined
        if (next?.tag !== sample?.tag || next?.type !== sample?.type) onTry(next)
        else if (next && !waiting && !paused && !settled) onAgain()
    }

    return (
        <tr className="tester__typed">
            <th scope="row">
                <div className="tester__try">
                    <input
                        className="input"
                        aria-label="Try a tag"
                        aria-describedby={refused ? id : undefined}
                        aria-invalid={refused ? true : undefined}
                        placeholder="Try a tag"
                        spellCheck={false}
                        maxLength={1024}
                        disabled={disabled}
                        value={tag}
                        onChange={(event) => setTag(event.target.value)}
                        onBlur={() => give(kind)}
                        onKeyDown={(event) => event.key === 'Enter' && give(kind)}
                    />
                    {kinds.length > 1 && (
                        <select
                            className="input"
                            aria-label="Kind of release to try"
                            disabled={disabled}
                            value={kind}
                            onChange={(event) => {
                                setKind(event.target.value)
                                give(event.target.value)
                            }}
                        >
                            <option value="">Kind told by the tag</option>
                            {kinds.map((kind) => (
                                <option key={kind.id} value={kind.id}>
                                    {kind.name}
                                </option>
                            ))}
                        </select>
                    )}
                </div>
                {sample && !current && !edited && (
                    <span className="ledger__under">{waiting ? 'Trying…' : 'Not tried.'}</span>
                )}
                {refused && (
                    <span className="fault" id={id} role="status">
                        <ErrorIcon />
                        <span>{refused}</span>
                    </span>
                )}
                {current && row && <Lines row={row} />}
            </th>
            <Cells actions={actions} row={current ? row : undefined} />
        </tr>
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
