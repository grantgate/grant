// SPDX-License-Identifier: Apache-2.0
// Result (04 §10.10): how the end of a run of the action becomes known, how long it is waited for, and what its
// card then says.

import { defaultRunTitle } from '@grantgate/card-model'
import {
    EXECUTOR_CAPABILITIES,
    LIMITS,
    offeredNames,
    RESULT_MODES,
    RESULT_NAMES,
    type ResultMode,
    type RunStatus
} from '@grantgate/config-model'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { actionsOf } from '../action-facts.ts'
import { asWritten, inBox, RESULT_DEFAULTS } from '../action-sections.ts'
import { isItemList, isObject, member, type Step } from '../draft-document.ts'
import { emptied, type SectionForm } from './action-basics.tsx'
import { Unreadable } from './action-guards.tsx'
import { Labelled } from './labelled.tsx'
import { TemplateField } from './template-field.tsx'
import { holding, kept, Ways } from './ways.tsx'

/** How Grant learns of the end, under each way a kind of executor can be followed. */
const LEARNED = {
    provider_status: 'result.learnedProvider',
    callback: 'result.learnedCallback',
    manual: 'result.learnedManual',
    fire_and_forget: 'result.learnedForgotten'
} as const satisfies Record<ResultMode, string>
/** What is said besides where the kind has a provider that can be asked: `settles`, in core. */
const WITH_PROVIDER = {
    callback: 'result.withProviderCallback',
    manual: 'result.withProviderManual'
} as const satisfies Partial<Record<ResultMode, string>>

/** The way a result is followed, where it is one Grant knows. */
const knownMode = (mode: unknown) => RESULT_MODES.find((each) => each === mode)
const MODE_KEYS = {
    provider_status: 'action.line.mode.provider_status',
    callback: 'action.line.mode.callback',
    manual: 'action.line.mode.manual',
    fire_and_forget: 'action.line.mode.fire_and_forget'
} as const satisfies Record<ResultMode, string>

type TitleWord =
    | 'result.titleSucceeded'
    | 'result.titleFailed'
    | 'result.titleCancelled'
    | 'result.titleTimedOut'

const TITLES: ReadonlyArray<readonly [key: string, label: TitleWord, status: RunStatus]> = [
    ['succeeded', 'result.titleSucceeded', 'succeeded'],
    ['failed', 'result.titleFailed', 'failed'],
    ['cancelled', 'result.titleCancelled', 'cancelled'],
    ['timedOut', 'result.titleTimedOut', 'timed_out']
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
function unoffered(kind: unknown, mode: unknown, t: TFunction<'build'>) {
    const why =
        kind === undefined ? t('result.noKind') : t('result.unknownKind', { kind: asWritten(kind) ?? '' })
    const known = knownMode(mode)
    const words = known ? t(`action.line.mode.${known}`) : undefined

    return mode === undefined ? why : `${why}${t('result.written', { mode: words ?? JSON.stringify(mode) })}`
}

export function ResultSection({ action, document, published, canEdit, found, put }: SectionForm) {
    const { t } = useTranslation('build')
    const result = action.result
    if (!shown(result)) {
        return <Unreadable what={t('result.unreadable')} found={found(['result'])} />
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
    const known = knownMode(mode)
    const cannot = known ? t(`action.line.mode.${known}`) : undefined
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

        return each.length > 1
            ? t('result.untitledMany', { titles: each.join(t('actions.listOr')) })
            : t('result.untitled', { titles: each.join(t('actions.listOr')) })
    }

    return (
        <fieldset className="actform edits" disabled={!canEdit}>
            {modes ? (
                <Ways
                    legend={t('result.howKnown')}
                    name="mode"
                    help={member(result, 'mode') === undefined ? t('result.noneWritten') : undefined}
                    options={modes.map((each) => [
                        each,
                        t(MODE_KEYS[each]),
                        modes.includes('provider_status')
                            ? `${t(LEARNED[each])}${
                                  each === 'callback'
                                      ? t(WITH_PROVIDER.callback)
                                      : each === 'manual'
                                        ? t(WITH_PROVIDER.manual)
                                        : ''
                              }`
                            : t(LEARNED[each])
                    ])}
                    chosen={mode}
                    otherwise={cannot && t('result.cannot', { mode: cannot })}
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
                <p className="soft">
                    {unoffered(member(action.executor, 'kind'), member(result, 'mode'), t)}
                </p>
            )}
            <Labelled
                label={t('result.timeout')}
                help={t('result.timeoutHelp', {
                    what: t(
                        mode === 'fire_and_forget' ? 'result.timeoutNotFollowed' : 'result.timeoutFollowed'
                    ),
                    default: RESULT_DEFAULTS.timeout
                })}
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
                    <legend className="label">{t('result.titles')}</legend>
                    <p className="help">{t('result.titlesHelp', { count: LIMITS.resultTitle })}</p>
                    {TITLES.map(([key, name, status]) => (
                        <TemplateField
                            key={key}
                            label={t(name)}
                            into={t(name)}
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
                <Unreadable what={t('result.unreadableTitles')} many found={found(['result', 'titles'])} />
            )}
            <TemplateField
                label={t('result.note')}
                into={t('result.note')}
                context="result"
                names={names}
                disabled={!canEdit}
                // A null is the note there is none of.
                value={written(member(result, 'note') ?? undefined)}
                problems={found(['result', 'note'])}
                help={t('result.noteHelp', { count: LIMITS.resultNote })}
                onChange={(typed) => text(['note'], typed)}
            />
        </fieldset>
    )
}
