// SPDX-License-Identifier: Apache-2.0
// Result (04 §10.10): how the end of a run of the action becomes known, how long it is waited for, and what its
// card then says.

import { defaultRunTitle } from '@grantgate/card-model'
import {
    EXECUTOR_CAPABILITIES,
    LIMITS,
    offeredNames,
    RESULT_NAMES,
    type ResultMode,
    type RunStatus
} from '@grantgate/config-model'
import { actionsOf } from '../action-facts.ts'
import { asWritten, inBox, RESULT_DEFAULTS, RESULTS } from '../action-sections.ts'
import { isItemList, isObject, member, type Step } from '../draft-document.ts'
import { emptied, type SectionForm } from './action-basics.tsx'
import { Unreadable } from './action-guards.tsx'
import { Labelled } from './labelled.tsx'
import { TemplateField } from './template-field.tsx'
import { holding, kept, Ways } from './ways.tsx'

/** How Grant learns of the end, under each way a kind of executor can be followed. */
const LEARNED: Record<ResultMode, string> = {
    provider_status: 'Grant asks the provider until the run ends there, and records how it ended.',
    callback: 'The job tells Grant how it ended. The run is not done until it has.',
    manual: 'Someone says on the run how it ended.',
    fire_and_forget: 'The run counts as succeeded as soon as it is taken: nothing more is asked of it.'
}
/** What is said besides where the kind has a provider that can be asked: `settles`, in core. */
const WITH_PROVIDER: Partial<Record<ResultMode, string>> = {
    callback:
        ' Where the provider says the run failed or was cancelled, that ends it too; its success there does not.',
    manual: ' The provider is not asked.'
}
const TITLES: ReadonlyArray<readonly [key: string, label: string, status: RunStatus]> = [
    ['succeeded', 'Title when it succeeds', 'succeeded'],
    ['failed', 'Title when it fails', 'failed'],
    ['cancelled', 'Title when it is cancelled', 'cancelled'],
    ['timedOut', 'Title when it times out', 'timed_out']
]

/** Whether a part of the result can be shown field by field: not one the JSON page has left as something else. */
const shown = (part: unknown) => part === undefined || isObject(part)
/** What an action of this kind can be followed by; nothing for a kind that is not known. */
const modesOf = (action: Record<string, unknown>) =>
    (
        member(EXECUTOR_CAPABILITIES, String(member(action.executor, 'kind'))) as
            | { modes: readonly ResultMode[] }
            | undefined
    )?.modes

export function saidByResult(path: readonly Step[], _: string, action: Record<string, unknown>) {
    const [field, part, key] = path
    if (field !== 'result') return false
    // What cannot be shown is said with the words that stand for it.
    if (!shown(action.result)) return true
    // Of the titles, only those with a box here: of another key, the check's words are listed above.
    if (part === 'titles') {
        return !shown(member(action.result, 'titles')) || TITLES.some(([title]) => title === key)
    }

    return part === 'timeout' || part === 'note' || (part === 'mode' && modesOf(action) !== undefined)
}

/** What is written, as a box holds it. */
const written = (value: unknown) => (value === undefined ? '' : asWritten(value))

/** Said in place of the ways where none can be offered. */
function unoffered(kind: unknown, mode: unknown) {
    const why =
        kind === undefined
            ? 'Say what it runs, under Executor, to choose how its end is known.'
            : `Grant does not know the kind “${asWritten(kind)}”, so no way can be chosen here.`
    const words = typeof mode === 'string' ? (member(RESULTS, mode) as string | undefined) : undefined

    return mode === undefined ? why : `${why} Written: ${words ?? JSON.stringify(mode)}.`
}

export function ResultSection({ action, document, published, canEdit, found, put }: SectionForm) {
    const result = action.result
    if (!shown(result)) {
        return <Unreadable what="The result is" found={found(['result'])} />
    }

    const live = actionsOf(published).find((each) => each.id === action.id)
    /** Writes under `result`. What that leaves empty is taken out with it, unless it is published empty. */
    const write = (path: readonly string[], value: unknown, kind: 'typing' | 'choice' = 'typing') => {
        let at = ['result', ...path]
        while (value === undefined && at.length > 1) {
            const holder = at.slice(0, -1)
            const others = Object.keys((holder.reduce<unknown>(member, action) as object) ?? {})
            const was = holder.reduce<unknown>(member, live)
            if (others.some((key) => key !== at.at(-1)) || (isObject(was) && !Object.keys(was).length)) break
            at = holder
        }
        put(at, value, kind)
    }
    /** A box's text, and what an emptied box stands for. */
    const text = (path: readonly string[], typed: string) =>
        write(path, typed || emptied(action, published, ['result', ...path]))

    const modes = modesOf(action)
    // Where no way can be offered, the written one is all there is to go by.
    const mode = modes ? holding(member(result, 'mode'), modes[0] as string) : member(result, 'mode')
    // A way Grant has, though not for this kind of executor, is said in its words.
    const cannot = typeof mode === 'string' ? (member(RESULTS, mode) as string | undefined) : undefined
    const titles = member(result, 'titles')
    const names = canEdit ? offeredNames(document, action, RESULT_NAMES) : undefined
    const channels = member(document, 'channels')
    const locales = [
        ...new Set(
            (isItemList(channels) ? channels : []).map((channel) =>
                channel.locale === 'th' ? ('th' as const) : ('en' as const)
            )
        )
    ]
    const label = String(action.label || action.id || '')
    /** What a title says where none is written, in each language a channel of the project is in. */
    const untitled = (status: RunStatus) => {
        const each = (locales.length ? locales : (['en'] as const)).map(
            (locale) => `“${defaultRunTitle(label, status, locale)}”`
        )

        return `Left empty: ${each.join(' or ')}${each.length > 1 ? ', by the channel’s language' : ''}.`
    }

    return (
        <fieldset className="actform edits" disabled={!canEdit}>
            {modes ? (
                <Ways
                    legend="How its end becomes known"
                    name="mode"
                    help={
                        member(result, 'mode') === undefined
                            ? 'None is written, so the first way of what it runs holds, also once that changes.'
                            : undefined
                    }
                    options={modes.map((each) => [
                        each,
                        RESULTS[each],
                        modes.includes('provider_status')
                            ? `${LEARNED[each]}${WITH_PROVIDER[each] ?? ''}`
                            : LEARNED[each]
                    ])}
                    chosen={mode}
                    otherwise={
                        cannot && `Set to ${cannot}, which this executor cannot do. Choose one of these.`
                    }
                    onChoose={(value) =>
                        write(
                            ['mode'],
                            kept(value, modes[0] as string, member(member(live, 'result'), 'mode')),
                            'choice'
                        )
                    }
                    found={found(['result', 'mode'])}
                />
            ) : (
                <p className="soft">{unoffered(member(action.executor, 'kind'), member(result, 'mode'))}</p>
            )}
            <Labelled
                label="Give up waiting after"
                help={`${
                    mode === 'fire_and_forget'
                        ? 'A run that is not followed is done once it is taken. A send that may or may not have been taken is held, with its lock, for at most this long'
                        : 'How long Grant waits for the end before the run counts as timed out'
                }: from 1m to 7d, such as 30m or 2h. Left empty: ${RESULT_DEFAULTS.timeout}.`}
                found={found(['result', 'timeout'])}
            >
                {(tied) => (
                    <input
                        {...tied}
                        className="input"
                        placeholder={RESULT_DEFAULTS.timeout}
                        spellCheck={false}
                        value={inBox(member(result, 'timeout'))}
                        onChange={(event) => text(['timeout'], event.target.value)}
                    />
                )}
            </Labelled>
            {shown(titles) ? (
                <fieldset className="control">
                    <legend className="label">Titles on its card</legend>
                    <p className="help">
                        A title is cut at {LIMITS.resultTitle} characters. The default card puts the release’s
                        tag after it.
                    </p>
                    {TITLES.map(([key, name, status]) => (
                        <TemplateField
                            key={key}
                            label={name}
                            into={name}
                            oneLine
                            context="result"
                            names={names}
                            disabled={!canEdit}
                            value={written(member(titles, key))}
                            problems={found(['result', 'titles', key])}
                            help={untitled(status)}
                            onChange={(typed) => text(['titles', key], typed)}
                        />
                    ))}
                </fieldset>
            ) : (
                <Unreadable what="The titles are" many found={found(['result', 'titles'])} />
            )}
            <TemplateField
                label="Note on its card"
                into="Note on its card"
                context="result"
                names={names}
                disabled={!canEdit}
                // A null is the note there is none of.
                value={written(member(result, 'note') ?? undefined)}
                problems={found(['result', 'note'])}
                help={`Shown on the card of a run’s end, such as what to do next, and cut at ${LIMITS.resultNote} characters. Left empty: none.`}
                onChange={(typed) => text(['note'], typed)}
            />
        </fieldset>
    )
}
