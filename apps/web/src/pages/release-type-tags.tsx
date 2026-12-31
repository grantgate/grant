// SPDX-License-Identifier: Apache-2.0
// How releases of a type arrive, which tags and branches are its releases, and how a version is read from a
// tag (04 §8, 03 §7.2–§7.4). Only what the server reads has a control; the rest is named and left alone.

import { isSentKind, takesSent, type WrittenSource } from '@grantgate/config-model'
import { Button, WarnIcon } from '@grantgate/ui'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { emptied } from '../action-facts.ts'
import { isItemList, isObject, keyOf, member, type Path, strings } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { sourcesOf } from '../release-type-facts.ts'
import { shownWords } from '../server-words.ts'
import { type PatternReading, readPattern } from '../tag-pattern.ts'
import { neverMatches } from '../tag-verdict.ts'
import { useUnfinished } from './configure.tsx'
import { Labelled } from './labelled.tsx'
import { Problems } from './problems.tsx'
import { Unwritable } from './release-type.tsx'
import { SENT, SENT_WORDS } from './release-type-new.tsx'
import { holding, kept, Ways } from './ways.tsx'

type Item = Record<string, unknown>

export interface TypeForm {
    type: Item
    /** The published type of the same id. */
    live: Item | undefined
    /** What is wrong at a path of the type. */
    found: (...path: string[]) => Located[]
    put: (path: Path, value: unknown, kind?: 'typing' | 'choice') => void
}

/** Why a pattern cannot be read, in the page's language where Grant wrote the sentence. */
const reasonOf = ({ wrong, words }: PatternReading) => wrong && shownWords(words, 'message', wrong).text

/** Whether a member is one a field can write into: an object, or nothing yet. */
const holds = (value: unknown) => value === undefined || isObject(value)
const written = (value: unknown) => value === undefined || typeof value === 'string'
/** A copy with none of the keys the page knows its list items by. */
const copied = <T,>(value: T) => JSON.parse(JSON.stringify(value)) as T

/** The sources of a way, each with where it stands in its list. */
const placesOf = (sources: readonly Item[], way: string) =>
    sources.flatMap((source, at): [number, Item][] => (source.kind === way ? [[at, source]] : []))

export function Arrival({ type, live, found, put }: TypeForm) {
    const { t } = useTranslation('build')
    // What a way had when it was unticked, so that ticking it again brings it back.
    const left = useRef(new Map<string, [number, Item][]>())
    const detection = type.detection
    const list = member(detection, 'sources')

    if (!holds(detection) || !(list === undefined || isItemList(list))) {
        return <Unwritable what={t('releaseTypes.arrival')} />
    }

    const sources = sourcesOf(type)
    // A list left empty is left out, unless the published type writes one.
    const write = (next: Item[]) => {
        const empty = member(member(live, 'detection'), 'sources') === undefined ? undefined : next
        put(['detection', 'sources'], next.length ? next : empty, 'choice')
    }
    /** A way ticked again takes what it had, or what is published of it, back to where that stood. */
    const tick = (way: string, on: boolean) => {
        if (!on) {
            left.current.set(way, placesOf(sources, way))
            write(sources.filter((source) => source.kind !== way))
            return
        }
        const back = left.current.get(way) ?? placesOf(sourcesOf(live ?? {}), way)
        const next = [...sources]
        for (const [at, source] of back) next.splice(at, 0, copied(source))
        write(back.length ? next : [...sources, { kind: way }])
    }
    // Where the check warns of a kind nothing sends, it says all there is to say of it.
    const warned = found('detection', 'sources').filter((issue) => issue.code === 'CFG-714')
    const unsaid = sources.filter(
        (source) =>
            typeof source.kind === 'string' &&
            !isSentKind(source.kind) &&
            !warned.some((issue) => (issue.at[4] as { key?: string }).key === keyOf(source))
    )

    return (
        <fieldset className="control">
            <legend className="label">{t('releaseTypes.arrival')}</legend>
            {SENT.map((way) => {
                const own = sources.filter((source) => source.kind === way)
                // A source that names a repository or a workflow takes nothing that is sent.
                const narrow =
                    own.length > 0 && !own.some((source) => takesSent(source as WrittenSource, way))

                return (
                    <div key={way}>
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={own.length > 0}
                                onChange={(event) => tick(way, event.target.checked)}
                            />
                            {t(SENT_WORDS[way])}
                        </label>
                        {narrow && (
                            <p className="fault fault--care">
                                <WarnIcon />
                                <span>
                                    {t('releaseTypes.narrowed')}{' '}
                                    <Button
                                        size="s"
                                        onClick={() =>
                                            write(
                                                sources.map((source) => {
                                                    if (source.kind !== way) return source
                                                    const { source: _, workflow: __, ...rest } = source
                                                    return rest
                                                })
                                            )
                                        }
                                    >
                                        {t('releaseTypes.widen')}
                                    </Button>
                                </span>
                            </p>
                        )}
                    </div>
                )
            })}
            {unsaid.map((source, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: two sources may be of one kind, and are only read
                <p key={at} className="help">
                    {t('releaseTypes.otherSource', { kind: String(source.kind) })}
                </p>
            ))}
            <Problems found={found('detection')} />
        </fieldset>
    )
}

type Syntax = 'glob' | 'regex'
type Written = { syntax: Syntax; value: string }

export function Tags(form: TypeForm) {
    const { t } = useTranslation('build')
    const matching = form.type.matching
    const paths = member(matching, 'paths')
    const warned = form.found('matching', 'paths').some((issue) => issue.code === 'CFG-715')

    if (!holds(matching)) return <Unwritable what={t('releaseTypes.tags')} />

    return (
        <>
            <Pattern {...form} />
            <Branches {...form} />
            {paths !== undefined && !(Array.isArray(paths) && paths.length === 0) && (
                <>
                    {!warned && <p className="help">{t('releaseTypes.paths')}</p>}
                    <Problems found={form.found('matching', 'paths')} />
                </>
            )}
        </>
    )
}

/** The tag pattern. One that takes every tag is held here until it is said to be meant. */
function Pattern({ type, live, found, put }: TypeForm) {
    const { t } = useTranslation('build')
    const id = useId()
    const [held, setHeld] = useState<Written>()
    // What was there when the person came to it: what "keep the earlier pattern" writes back.
    const [earlier, setEarlier] = useState<Written>()
    // What the draft had when the one held was first held: another since then is somebody else's.
    const [over, setOver] = useState<Written>()
    useUnfinished(held ? 'draft.unfinishedPattern' : undefined)
    const tagPattern = member(type.matching, 'tagPattern')
    const value = member(tagPattern, 'value')
    const syntax = member(tagPattern, 'syntax')

    if (!holds(tagPattern) || !written(value) || ![undefined, 'glob', 'regex'].includes(syntax as string)) {
        return <Unwritable what={t('releaseTypes.pattern')} />
    }

    const now = { syntax: (syntax ?? 'glob') as Syntax, value: (value ?? '') as string }
    const shown = held ?? now
    const reading = readPattern(shown.syntax, shown.value)
    const why = reasonOf(reading)
    // While one is held, what was there before it stays the earlier one.
    const come = () => {
        if (!held) setEarlier(now)
    }
    const commit = (next: Written, how: 'typing' | 'choice' = 'typing') => {
        setHeld(undefined)
        if (next.value !== now.value) put(['matching', 'tagPattern', 'value'], next.value, how)
        if (next.syntax !== now.syntax) {
            const before = member(member(member(live, 'matching'), 'tagPattern'), 'syntax')
            put(['matching', 'tagPattern', 'syntax'], kept(next.syntax, 'glob', before), 'choice')
        }
    }
    // Taking every tag is asked before it is taken.
    const write = (next: Written) => {
        if (!readPattern(next.syntax, next.value).all) return commit(next)
        if (!held) setOver(now)
        setHeld(next)
    }
    // Where the draft's pattern is another by now, merged in from elsewhere, only the held one goes.
    const keep = () => {
        if (over && (over.value !== now.value || over.syntax !== now.syntax)) setHeld(undefined)
        else commit(earlier ?? now, 'choice')
    }

    return (
        <>
            <Labelled
                label={t('releaseTypes.pattern')}
                help={t(shown.syntax === 'glob' ? 'releaseTypes.patternStars' : 'releaseTypes.patternRegex')}
                error={why ? t('releaseTypes.patternWrong', { why }) : undefined}
                found={found('matching', 'tagPattern')}
            >
                {(tied) => (
                    <input
                        {...tied}
                        className="input input--code"
                        value={shown.value}
                        maxLength={512}
                        spellCheck={false}
                        autoCapitalize="off"
                        onFocus={come}
                        onChange={(event) => write({ ...shown, value: event.target.value })}
                    />
                )}
            </Labelled>
            <fieldset>
                <legend className="sr-only">{t('releaseTypes.syntax')}</legend>
                <div className="seg">
                    {(['glob', 'regex'] as const).map((each) => (
                        <label key={each}>
                            <input
                                type="radio"
                                name={id}
                                checked={shown.syntax === each}
                                onChange={() => {
                                    come()
                                    write({ ...shown, syntax: each })
                                }}
                            />
                            {t(each === 'glob' ? 'releaseTypes.glob' : 'releaseTypes.regex')}
                        </label>
                    ))}
                </div>
            </fieldset>
            {held ? (
                <div role="alert" className="space-y-2">
                    <p className="fault fault--care">
                        <WarnIcon />
                        <span>
                            {t(
                                reading.all === 'flat'
                                    ? 'releaseTypes.takesFlatHeld'
                                    : 'releaseTypes.takesAllHeld'
                            )}
                        </span>
                    </p>
                    <span className="rtype__do">
                        <Button size="s" variant="danger" onClick={() => commit(held, 'choice')}>
                            {t(reading.all === 'flat' ? 'releaseTypes.takeFlat' : 'releaseTypes.takeAll')}
                        </Button>
                        <Button size="s" variant="quiet" onClick={keep}>
                            {t('releaseTypes.keepPattern')}
                        </Button>
                    </span>
                </div>
            ) : (
                reading.all && (
                    <p className="fault fault--care">
                        <WarnIcon />
                        <span>
                            {t(reading.all === 'flat' ? 'releaseTypes.takesFlat' : 'releaseTypes.takesAll')}
                        </span>
                    </p>
                )
            )}
        </>
    )
}

/** One branch glob a line, as they are typed; the draft holds those that say something. */
function Branches({ type, live, found, put }: TypeForm) {
    const { t } = useTranslation('build')
    const value = member(type.matching, 'branches')
    const list = strings(value)
    const lines = (text: string) =>
        text
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
    const [text, setText] = useState(list.join('\n'))
    // Changed from elsewhere: what is typed makes another list than the draft's.
    if (lines(text).join('\n') !== lines(list.join('\n')).join('\n')) setText(list.join('\n'))

    if (!(value === undefined || (Array.isArray(value) && list.length === value.length))) {
        return <Unwritable what={t('releaseTypes.branches')} />
    }
    const wrong = list.map((glob) => reasonOf(readPattern('glob', glob))).find(Boolean)
    // The server matches a branch as it is written: one that no branch's name can be is said to match none.
    const dead = list.find(neverMatches)

    return (
        <>
            <div data-help="releaseType.matching.branches">
                <Labelled
                    label={t('releaseTypes.branches')}
                    help={t('releaseTypes.branchesHelp')}
                    error={wrong && t('releaseTypes.patternWrong', { why: wrong })}
                    found={found('matching', 'branches')}
                >
                    {(tied) => (
                        <textarea
                            {...tied}
                            className="input input--code"
                            rows={2}
                            spellCheck={false}
                            autoCapitalize="off"
                            value={text}
                            onChange={(event) => {
                                setText(event.target.value)
                                const next = lines(event.target.value)
                                const before = member(member(live, 'matching'), 'branches')
                                put(
                                    ['matching', 'branches'],
                                    next.length || before !== undefined ? next : undefined
                                )
                            }}
                        />
                    )}
                </Labelled>
            </div>
            {dead !== undefined && (
                <p className="fault fault--care">
                    <WarnIcon />
                    <span>
                        {t(
                            neverMatches(dead) === 'ref'
                                ? 'releaseTypes.branchRef'
                                : 'releaseTypes.branchSpaced',
                            {
                                branch: dead
                            }
                        )}
                    </span>
                </p>
            )}
        </>
    )
}

/** The CalVer format where none is given. */
const CALVER_FORMAT = 'YYYY.MM.DD'

/** The setting a scheme takes, with the words of its field. */
const SETTINGS = {
    calverFormat: ['releaseTypes.calverFormat', 'releaseTypes.calverFormatHelp'],
    pattern: ['releaseTypes.versionPattern', 'releaseTypes.versionPatternHelp']
} as const

const SCHEMES = {
    semver: ['releaseTypes.semver', 'releaseTypes.semverWhat'],
    calver: ['releaseTypes.calver', 'releaseTypes.calverWhat'],
    regex: ['releaseTypes.byRegex', 'releaseTypes.byRegexWhat'],
    none: ['releaseTypes.noVersion', 'releaseTypes.noVersionWhat']
} as const

export function Version({ type, live, found, put }: TypeForm) {
    const { t } = useTranslation('build')
    // The settings each scheme had when another was chosen over it: passing over a choice loses nothing.
    const left = useRef(new Map<unknown, unknown>())
    // Publishing writes out the format nobody gave: until the box is typed in, it stays the one to expect.
    const [typedFormat, setTypedFormat] = useState(false)
    const version = type.version

    if (!holds(version)) return <Unwritable what={t('releaseTypes.version')} />

    const scheme = holding(member(version, 'scheme'), 'semver')
    const before = member(live, 'version')
    /**
     * A scheme comes back with the settings it had here, or those published; another scheme's are refused
     * by publishing.
     */
    const choose = (next: string) => {
        if (next === scheme) return
        left.current.set(scheme, version)
        const published = member(before, 'scheme') === next ? before : undefined
        const fresh = next === 'semver' && before === undefined ? undefined : { scheme: next }
        put(['version'], left.current.has(next) ? left.current.get(next) : (published ?? fresh), 'choice')
    }
    const setting = (name: 'calverFormat' | 'pattern') => {
        const value = member(version, name)

        const [label, help] = SETTINGS[name]

        if (!written(value)) return <Unwritable what={t(label)} />
        const wrong =
            name === 'pattern' && typeof value === 'string'
                ? reasonOf(readPattern('regex', value))
                : undefined

        return (
            <Labelled
                label={t(label)}
                // Passed in: written in the message, its angle brackets would be read as a tag.
                help={t(help, { example: 'v(?P<major>\\d+)' })}
                error={wrong && t('releaseTypes.patternWrong', { why: wrong })}
                found={found('version', name)}
            >
                {(tied) => (
                    <input
                        {...tied}
                        className="input input--code"
                        value={
                            name === 'calverFormat' && !typedFormat && value === CALVER_FORMAT
                                ? ''
                                : ((value as string | undefined) ?? '')
                        }
                        placeholder={name === 'calverFormat' ? CALVER_FORMAT : undefined}
                        maxLength={name === 'calverFormat' ? 40 : 512}
                        spellCheck={false}
                        autoCapitalize="off"
                        onChange={(event) => {
                            if (name === 'calverFormat') setTypedFormat(true)
                            put(
                                ['version', name],
                                event.target.value || emptied(member(live, 'version'), name)
                            )
                        }}
                    />
                )}
            </Labelled>
        )
    }

    return (
        <>
            <Ways
                legend={t('releaseTypes.versionRead')}
                name="scheme"
                options={Object.entries(SCHEMES).map(([value, [name, what]]) => [value, t(name), t(what)])}
                chosen={scheme}
                onChoose={choose}
                found={found('version').filter((issue) => issue.at.length < 4 || issue.at[3] === 'scheme')}
            />
            {scheme === 'calver' && setting('calverFormat')}
            {scheme === 'regex' && setting('pattern')}
        </>
    )
}
