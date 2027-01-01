// SPDX-License-Identifier: Apache-2.0
// "Tried on your releases" (04 §11.2): what the rule being written does to the buttons of the latest
// releases, as the server judges it, and which rule has its way where two recommend.

import { ApprovalsIcon, CloseIcon, ErrorIcon, LockIcon, Note, StarIcon, WarnIcon } from '@grantgate/ui'
import type { Joined } from '@grantgate/words'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TriedTag } from '../api.ts'
import { Checked, kept } from '../said.tsx'
import { type Mark, type Table, type Tried, type TriedRow, tableOf } from '../tried.ts'
import type { CheckView } from './rule-check.ts'

const REFUSALS = {
    'release.ambiguous_type': 'tester.refusalAmbiguousType',
    'release.missing_fields': 'tester.refusalMissingFields'
} as const

const MARKS = {
    recommended: { words: 'tester.recommended', Icon: StarIcon, tone: 'good' },
    passed: { words: 'tester.passed', Icon: CloseIcon },
    warn: { words: 'tester.warned', Icon: WarnIcon, tone: 'care' },
    disable: { words: 'tester.heldBack', Icon: LockIcon, tone: 'care' },
    hide: { words: 'tester.hidden', Icon: CloseIcon, tone: 'care' },
    approval: { words: 'tester.needsApproval', Icon: ApprovalsIcon }
} as const satisfies Record<Mark, { words: string; Icon: typeof StarIcon; tone?: 'good' | 'care' }>

/** Why changes are not being tried: a box has the focus, or none can be made here. */
export type Held = 'typing' | 'locked'

const HELD = {
    typing: 'tester.typing',
    // Also for a moment, while a review is prepared or the draft is dropped: the words claim no more.
    locked: 'tester.locked'
} as const satisfies Record<Held, string>

type Kind = { id: string; name: string }

/** Of a button the rule cannot be said to do anything to. */
const STATES = {
    absent: 'tester.notOffered',
    untried: 'tester.notTried',
    unjudged: 'tester.notJudged'
} as const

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
    const { t } = useTranslation('build')
    const id = useId()
    const { tried, behind, waiting = false, paused, tagCurrent } = check
    const failed = Boolean(check.unsaid)
    const table = tried && tableOf(tried, ruleKey, t)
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
                {t('tester.title')}
            </h2>
            {unready ? (
                <p className="soft">{t('tester.nothing')}</p>
            ) : !table ? (
                <p className="soft">
                    {failed ? t('tester.couldNotTry') : held ? t(HELD[held]) : t('tester.trying')}
                </p>
            ) : (
                <>
                    {behind && (
                        <p className="soft" role="status">
                            {failed ? t('tester.asLast') : held ? t(HELD[held]) : t('tester.tryingChanges')}
                        </p>
                    )}
                    {sampleMatches &&
                        tried?.warnings.map((warning, at) => (
                            <p key={warning} className="soft">
                                {kept(tried.warningWords?.[at], 'message', warning)}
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
    const { t } = useTranslation('build')
    const released = rows.filter((row) => !row.sample)

    return (
        <>
            {clash && showClash && (
                <Note
                    tone="care"
                    title={t('tester.clashTitle', { tag: clash.tag })}
                    actions={
                        <Link
                            to="/projects/$project/configure/rules"
                            params={{ project }}
                            className="underline"
                        >
                            {t('tester.changeOrder')}
                        </Link>
                    }
                >
                    {t('tester.clashBody', {
                        mine: clash.mine,
                        rule: clash.rule,
                        theirs: clash.theirs,
                        winner: clash.mineWins
                            ? t('tester.thisOne')
                            : t('tester.quotedRule', { rule: clash.rule })
                    })}
                </Note>
            )}
            {released.length === 0 && <p className="soft">{t('tester.noRelease')}</p>}
            {actions.length === 0 && <p className="soft">{t('tester.doesNothing')}</p>}
            <div className="tester__scroll">
                <table className="ledger">
                    <thead>
                        <tr>
                            <th scope="col">{t('tester.release')}</th>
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
            <p className="help">{t('tester.help')}</p>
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
const Cells = ({ actions, row }: { actions: Table['actions']; row: TriedRow | undefined }) => {
    const { t } = useTranslation('build')

    return actions.map((action, column) => (
        <td key={action.id} data-label={row && action.name}>
            {row?.cells[column]?.map(({ marks, state, places }) => (
                <span key={places ?? ''} className="tester__cell">
                    {state ? <span className="soft">{t(STATES[state])}</span> : <Marks marks={marks} />}
                    {places && <span className="soft">{t('tester.inPlaces', { places })}</span>}
                </span>
            ))}
        </td>
    ))
}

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
    const { t } = useTranslation('build')
    const id = useId()
    const current = !edited && settled
    // A sample that is no release is a message and what to do; another refusal of it has a title and a detail.
    const words = tried?.refusedWords
    const asRelease = typeof words === 'object' && words !== null && 'message' in words
    const refused = current
        ? tried?.refusedCode && REFUSALS[tried.refusedCode as keyof typeof REFUSALS]
            ? t(REFUSALS[tried.refusedCode as keyof typeof REFUSALS])
            : tried?.refusedMessage &&
              (asRelease ? (
                  <Checked message={tried.refusedMessage} words={words as Joined} />
              ) : (
                  kept(words, 'detail', tried.refusedMessage)
              ))
        : undefined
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
                        aria-label={t('tester.tryTag')}
                        aria-describedby={refused ? id : undefined}
                        aria-invalid={refused ? true : undefined}
                        placeholder={t('tester.tryTag')}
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
                            aria-label={t('tester.kindToTry')}
                            disabled={disabled}
                            value={kind}
                            onChange={(event) => {
                                setKind(event.target.value)
                                give(event.target.value)
                            }}
                        >
                            <option value="">{t('tester.kindByTag')}</option>
                            {kinds.map((kind) => (
                                <option key={kind.id} value={kind.id}>
                                    {kind.name}
                                </option>
                            ))}
                        </select>
                    )}
                </div>
                {sample && !current && !edited && (
                    <span className="ledger__under">
                        {waiting ? t('tester.trying') : t('tester.notTriedDot')}
                    </span>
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
    const { t } = useTranslation('build')
    if (!marks.length) return <span className="soft">{t('tester.asUsual')}</span>

    return marks.map((mark) => {
        const spec = MARKS[mark]
        const tone = 'tone' in spec ? spec.tone : undefined

        return (
            <span key={mark} className={tone ? `outcome outcome--${tone}` : 'outcome'}>
                <spec.Icon />
                {t(spec.words)}
            </span>
        )
    })
}
