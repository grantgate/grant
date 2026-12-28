// SPDX-License-Identifier: Apache-2.0
// One rule (04 §11.2): what it says as a sentence, then what it is made of. The condition and the reason are
// checked by the server while they are typed.

import { Button, ErrorIcon, WarnIcon } from '@grantgate/ui'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { actionsOf, environmentsOf, inShownOrder, releaseTypesOf } from '../action-facts.ts'
import type { TriedTag } from '../api.ts'
import { isItemList, isObject, keyOf, member, type Path } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import { failingNote, isTextsOrAbsent, OUTCOMES, ruleName, ruleSentence, rulesOf } from '../rule-words.ts'
import { Choices } from './choices.tsx'
import { useBuilder } from './configure.tsx'
import { readAt, useFollowed } from './follow.ts'
import { IdField } from './id-field.tsx'
import { Labelled } from './labelled.tsx'
import { Problems } from './problems.tsx'
import { kindChoices, useRuleCheck } from './rule-check.ts'
import { RuleTester } from './rule-tester.tsx'
import { Said, UnreadableRules } from './said.tsx'
import { TemplateField } from './template-field.tsx'
import { When } from './when.tsx'

const ROUTE = '/projects/$project/configure/rules/$rule'
const ID = /^[a-z][a-z0-9-]{0,39}$/
type Rule = Record<string, unknown>

/** What a rule can do to any number of actions, each under the words the sentences use for it. */
const HOLDING = OUTCOMES.filter(([outcome]) => outcome !== 'recommend')
/** What is worth knowing of one before ticking it. */
const NOTES: Record<string, string> = {
    warn: 'Whoever presses it is asked to confirm, with the reason in view.',
    disable: 'Its button is shown, and cannot be pressed.',
    hide: 'Its button is not shown.',
    requireApproval: 'A run of it then needs at least one approval.'
}

export function ProjectRule() {
    const { project, document: draft, canEdit } = useBuilder()
    const { rule: id } = useParams({ from: ROUTE })
    const { at } = readAt(useSearch({ from: ROUTE }))
    const navigate = useNavigate({ from: ROUTE })
    const { item, alike, first, gone } = useFollowed(rulesOf(draft), id, at, (now, key) => {
        void navigate({
            params: { project, rule: now },
            search: readAt({ at: key }),
            // The same rule under its new id: nothing on the page is left behind.
            ignoreBlocker: true,
            replace: true,
            resetScroll: false
        })
    })

    const written = member(draft, 'rules')
    if (written !== undefined && !isItemList(written)) {
        return (
            <div className="space-y-4">
                <h1 className="title">Rule</h1>
                <UnreadableRules />
            </div>
        )
    }

    if (!item) {
        return (
            <div className="space-y-4">
                <h1 className="title">No such rule</h1>
                <p role={gone ? 'alert' : undefined}>
                    {gone
                        ? 'This rule is not in the draft any more: someone removed it, or gave it another id.'
                        : `This rule is not in the ${canEdit ? 'draft' : 'configuration'}.`}
                </p>
                <Link to="/projects/$project/configure/rules" params={{ project }} className="underline">
                    Back to the rules
                </Link>
            </div>
        )
    }

    // Its own for each rule: nothing of one that was shown goes on to the next.
    return <Page key={keyOf(item)} rule={item} alike={alike} first={first} />
}

/** Whether what has the focus is written in a word at a time. */
const isTextBox = (field: Element) =>
    field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.type === 'text')

/** Said in place of a field whose value is of another kind than the field writes. */
const Unwritable = ({ what }: { what: string }) => (
    <p className="fault">
        <ErrorIcon />
        <span>{what} cannot be changed here. Correct it in the JSON of the configuration.</span>
    </p>
)

function Page({ rule, alike, first }: { rule: Rule; alike: number; first: boolean }) {
    const builder = useBuilder()
    const { project, document: draft, published, canEdit, issues, edit, drops } = builder
    const [refused, setRefused] = useState<string>()
    const key = keyOf(rule) as string
    const text = (value: unknown) => (typeof value === 'string' ? value : '')
    const when = text(rule.when)
    const reason = text(rule.reason)
    // Releases are not tried in the middle of a word: a box is left first.
    const [typing, setTyping] = useState(false)
    const [typed, setSample] = useState<TriedTag>()
    const kinds = kindChoices(draft)
    // A kind taken out of the draft is not asked for any more.
    const sample =
        typed?.type === undefined || kinds.some(({ id }) => id === typed.type) ? typed : { tag: typed.tag }
    const check = useRuleCheck(builder, key, when, reason, typing, sample)
    const { answer, unasked, paused, again } = check
    const form = useRef<HTMLDivElement>(null)
    // A box that is taken away, or disabled, under the focus says nothing of having been left.
    useEffect(() => {
        const held = document.activeElement
        if (typing && !(canEdit && held && form.current?.contains(held) && isTextBox(held))) setTyping(false)
    })

    const put = (path: Path, value: unknown, kind: 'typing' | 'choice' = 'typing') =>
        setRefused(edit(['rules', { key }, ...path], value, kind))
    const found = (...path: string[]) => issuesAt(issues, ['rules', { key }, ...path])
    /** What the server said of this text, and what else is wrong with the field. */
    const told = (field: 'when' | 'reason', now: string) => {
        const own = found(field)
        // Each field keeps the problems of its own text while that text is unchanged.
        if (!answer || answer[field] !== now) return own
        const said = answer.problems
            .filter((problem) => problem.pointer[2] === field)
            // Of an earlier text the places are not the places any more.
            .map(({ range, ...problem }) =>
                answer[field] === now && range ? { ...problem, range } : problem
            )

        return [...said, ...own.filter((issue) => !said.some((each) => each.message === issue.message))]
    }

    const live = rulesOf(published).find((each) => each.id === rule.id)
    const scope = isObject(rule.appliesTo) ? rule.appliesTo : {}
    const chosen = (list: string) => [member(scope, list) ?? []].flat().map(String)
    const applies = (list: 'releaseTypes' | 'environments', ids: string[]) => {
        const next: Record<string, unknown> = { ...scope, [list]: ids }
        // Nothing chosen is what leaving it out means, which is how it is written unless published otherwise.
        if (!ids.length && member(member(live, 'appliesTo'), list) === undefined) delete next[list]
        const gone = !Object.keys(next).length && member(live, 'appliesTo') === undefined
        put(['appliesTo'], gone ? undefined : next, 'choice')
    }

    const then = rule.then ?? {}
    const recommended = text(member(then, 'recommend'))
    // Each id once, as a merge may leave two of one, and none without: a rule names an action by it.
    const actions = [
        ...new Map(
            inShownOrder(actionsOf(draft)).flatMap(({ id, label }) =>
                typeof id === 'string' && id ? [[id, { id, name: String(label || id) }]] : []
            )
        ).values()
    ]
    const lost = recommended !== '' && !actions.some((each) => each.id === recommended)
    const recommend = (id: string) => {
        // Nothing is a key left out: written there as undefined, it would still be taken for one.
        if (rule.then === undefined) put(['then'], id ? { recommend: id } : {}, 'choice')
        else put(['then', 'recommend'], id || undefined, 'choice')
    }
    const holds = (outcome: string, ids: string[]) => {
        // As with where it applies: an empty list is left out, unless the published rule writes it.
        const kept = ids.length > 0 || member(member(live, 'then'), outcome) !== undefined
        if (rule.then === undefined) put(['then'], kept ? { [outcome]: ids } : {}, 'choice')
        else put(['then', outcome], kept ? ids : undefined, 'choice')
    }
    const writable = (value: unknown) => value === undefined || typeof value === 'string'
    const conditionFound = told('when', when)
    const reasonFound = told('reason', reason)
    /** The fields that say what is wrong with them; anything else wrong with the rule is listed above. */
    const fields = [
        'id',
        'appliesTo',
        'then',
        ...['name', 'when', 'reason'].filter((each) => writable(rule[each]))
    ]
    const listed = found().filter((issue) => !fields.includes(String(issue.at[2])))
    const note = failingNote(rule, draft)
    const twin = rulesOf(draft).some((each) => keyOf(each) !== key && each.id === rule.id)
    const stays = !twin && rulesOf(published).some((each) => each.id === rule.id)

    return (
        <div className="space-y-4 rulepage">
            <div className="toolbar">
                <h1 className="title">{ruleName(rule)}</h1>
            </div>
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{refused}</span>
                </p>
            )}
            {canEdit && <p className="soft phone-only">To change it, open this on a wider screen.</p>}
            {alike > 1 && (
                <p role="status" className="soft">
                    {alike} rules have this id.{' '}
                    {first
                        ? 'This is the first of them: open another from the list.'
                        : 'Check that this is the one you meant: the list opens each.'}
                </p>
            )}
            <p className="sentence">
                <Said parts={ruleSentence(draft, rule)} />
            </p>
            {note && <p className="soft">{note}</p>}
            {listed.length > 0 && <Problems found={listed} />}
            {/* The form is left out on a narrow screen, and what its fields say is wrong with it. */}
            <div className="phone-only">
                <Problems
                    found={[
                        ...found('name'),
                        ...found('id'),
                        ...conditionFound,
                        ...found('appliesTo'),
                        ...found('then'),
                        ...reasonFound
                    ].map(({ code, severity, message }) => ({ code, severity, message }))}
                />
            </div>
            {/* biome-ignore lint/a11y/noStaticElementInteractions: hears which of its fields has the focus */}
            <div
                ref={form}
                className="ruleform edits"
                onFocus={({ target }) => setTyping(isTextBox(target))}
                onBlur={() => setTyping(false)}
            >
                <fieldset className="ruleform__part" disabled={!canEdit}>
                    {writable(rule.name) ? (
                        <Labelled label="Name" found={found('name')}>
                            {(tied) => (
                                <input
                                    {...tied}
                                    className="input"
                                    value={text(rule.name)}
                                    maxLength={60}
                                    onChange={(event) => put(['name'], event.target.value)}
                                />
                            )}
                        </Labelled>
                    ) : (
                        <Unwritable what="The name" />
                    )}
                    <IdField
                        id={text(rule.id)}
                        held={stays ? 'It stays once published.' : undefined}
                        help="Made from the name. It can change until the rule is published."
                        found={found('id')}
                        problemOf={(typed) => {
                            if (!ID.test(typed)) {
                                return 'Use lower-case letters, digits and hyphens, starting with a letter; at most 40.'
                            }
                            const taken = (each: Rule) => each.id === typed && keyOf(each) !== key
                            if (rulesOf(draft).some(taken)) return 'Another rule has this id.'
                            return rulesOf(published).some(taken)
                                ? 'The published configuration has a rule with this id. Choose another.'
                                : undefined
                        }}
                        write={(typed) => put(['id'], typed, 'choice')}
                    />
                </fieldset>
                {rule.when === undefined || typeof rule.when === 'string' ? (
                    <When
                        key={drops}
                        project={project}
                        when={when}
                        document={draft}
                        problems={conditionFound}
                        disabled={!canEdit}
                        onWrite={(value, made) => put(['when'], value, made)}
                    />
                ) : (
                    <>
                        <h2 className="h">When</h2>
                        <Unwritable what="The condition" />
                    </>
                )}
                <fieldset className="ruleform__part" disabled={!canEdit}>
                    {isObject(rule.appliesTo ?? {}) &&
                    isTextsOrAbsent(member(rule.appliesTo, 'releaseTypes')) &&
                    isTextsOrAbsent(member(rule.appliesTo, 'environments')) ? (
                        <>
                            <Choices
                                legend="Only these kinds of release"
                                options={releaseTypesOf(draft)}
                                chosen={chosen('releaseTypes')}
                                onChoose={(ids) => applies('releaseTypes', ids)}
                            >
                                <p className="help">With none ticked, every kind.</p>
                            </Choices>
                            <Choices
                                legend="Only in these environments"
                                options={environmentsOf(draft)}
                                chosen={chosen('environments')}
                                onChoose={(ids) => applies('environments', ids)}
                            >
                                <p className="help">With none ticked, everywhere.</p>
                            </Choices>
                        </>
                    ) : (
                        <Unwritable what="Where it applies" />
                    )}
                    <Problems found={found('appliesTo')} />

                    <h2 className="h">Then</h2>
                    {!isObject(then) ? (
                        <Unwritable what="What it does" />
                    ) : !writable(then.recommend) ? (
                        <Unwritable what="What it recommends" />
                    ) : (
                        <Labelled label="Recommend">
                            {(tied) => (
                                <select
                                    {...tied}
                                    className="input"
                                    value={recommended}
                                    onChange={(event) => recommend(event.target.value)}
                                >
                                    <option value="">Nothing</option>
                                    {actions.map((action) => (
                                        <option key={action.id} value={action.id}>
                                            {action.name}
                                        </option>
                                    ))}
                                    {lost && <option value={recommended}>missing: {recommended}</option>}
                                </select>
                            )}
                        </Labelled>
                    )}
                    {actions.length === 0 && (
                        <p className="soft">
                            The project has no action yet: add one on{' '}
                            <Link
                                to="/projects/$project/configure/actions"
                                params={{ project }}
                                className="underline"
                            >
                                the Actions page
                            </Link>
                            .
                        </p>
                    )}
                    {isObject(then) &&
                        // With no action to offer, only a list that names something is left to untick.
                        HOLDING.filter(
                            ([outcome]) => actions.length || [then[outcome] ?? []].flat().length
                        ).map(([outcome, words]) =>
                            isTextsOrAbsent(then[outcome]) ? (
                                <Choices
                                    key={outcome}
                                    legend={`${words.charAt(0).toUpperCase()}${words.slice(1)}`}
                                    options={actions}
                                    chosen={[then[outcome] ?? []].flat().map(String)}
                                    onChoose={(ids) => holds(outcome, ids)}
                                >
                                    {NOTES[outcome] && <p className="help">{NOTES[outcome]}</p>}
                                </Choices>
                            ) : (
                                <Unwritable key={outcome} what={`What it says to ${words}`} />
                            )
                        )}
                    <Problems found={found('then')} />

                    {writable(rule.reason) ? (
                        <TemplateField
                            label="Reason, as people read it"
                            context="rule.reason"
                            value={reason}
                            problems={reasonFound}
                            help="People read it with what the rule does to a button, such as why one is held back."
                            onChange={(value) => put(['reason'], value)}
                        />
                    ) : (
                        <Unwritable what="The reason" />
                    )}
                </fieldset>
            </div>
            {(canEdit || check.tried) && (
                <RuleTester
                    project={project}
                    ruleKey={key}
                    check={check}
                    held={canEdit ? (typing ? 'typing' : undefined) : 'locked'}
                    unready={!when.trim() || conditionFound.some((each) => each.severity === 'error')}
                    kinds={kinds}
                    sample={sample}
                    onTry={setSample}
                    onAgain={check.again}
                />
            )}
            {/* Outside the form: it is said on a narrow screen too, where what was checked is. */}
            {unasked && (
                <div role="status">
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
            )}
        </div>
    )
}
