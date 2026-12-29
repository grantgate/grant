// SPDX-License-Identifier: Apache-2.0
// What of a configuration reads a project variable (04 §14.1), found by the parsers publishing uses and
// never by looking for text, and what publishing says of a read once the variable is not there. The texts
// walked are those `checkConfig` reads; the tests hold both to it.

import { EXECUTOR_CAPABILITIES, type ExecutorKind, redactSecrets } from '@grantgate/config-model'
import {
    allows,
    type ContextId,
    compileCel,
    judgeNames,
    mentionedNames,
    parseTemplate,
    type TemplateAst
} from '@grantgate/expression'
import { fits, isItemList, isObject, keyOf, member, type Path, valueAt } from './draft-document.ts'
import { textOf } from './environment-facts.ts'

type Item = Record<string, unknown>

/**
 * Webhook addresses that hold their own key, by their shapes: Google Chat, Slack, Discord, Teams and the
 * workflows that took the place of its webhooks. Whoever reads one can post with it.
 */
const WEBHOOKS = [
    /chat\.googleapis\.com\/v1\/spaces\/[\w-]+\/messages\?[^\s#]*\btoken=[\w%-]/i,
    /hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/\w+\/\w+\/[\w-]/i,
    /discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]/i,
    /(?:\.webhook\.office\.com\/webhookb2|outlook\.office(?:365)?\.com\/webhook)\/[\w@-]+\/IncomingWebhook\/\w/i,
    /(?:logic\.azure\.com|api\.powerplatform\.com)(?::\d+)?\/[^\s#]*[?&]sig=[\w%-]/i
]

/**
 * How much of a value is looked through for an address. A variable takes 2,048 characters, so only a
 * hand-written document holds more, and there a long one would be slow to search.
 */
const SEARCHED = 4096

/** Whether a value has the shape of a token, a private key, or an address with its own key. */
export function holdsCredential(value: string) {
    if (redactSecrets(value) !== value) return true
    const head = value.slice(0, SEARCHED)

    return WEBHOOKS.some((shape) => shape.test(head))
}

/** What of its owner a text is. */
export type Part =
    | 'visible'
    | 'inputDefault'
    | 'inputVisible'
    | 'remote'
    | 'mapping'
    | 'settings'
    | 'result'
    | 'when'
    | 'reason'
    | 'route'
    | 'card'
    | 'issueUrl'
    | 'channel'

export type OwnerKind = 'action' | 'rule' | 'route' | 'card' | 'releaseType' | 'channel' | 'secret'

export interface Owner {
    kind: OwnerKind
    /** Its key in the draft. */
    key: string
    id: string
    /** What people call it; empty where nothing does. */
    name: string
    /** The list itself, where it cannot be read as one of items. */
    whole?: true
}

/** Somewhere a condition or a template stands. */
export interface Place {
    owner: Owner
    part: Part
}

export interface Text extends Place {
    /** What an edit of the draft can name, and the steps from there to the text. */
    path: Path
    rest: readonly (string | number)[]
    source: string
    context: ContextId
    /** A CEL condition, or a `{{ path }}` template. */
    cel: boolean
    /** An item of a checklist, which must come to some words. */
    item?: true
    /** Of the settings of where an action runs: the executor they are part of. */
    executor?: unknown
}

export const owner = (kind: OwnerKind, item: Item, ...names: string[]): Owner => ({
    kind,
    key: keyOf(item) ?? '',
    id: textOf(item.id),
    name: names.map((name) => textOf(item[name])).find((said) => said !== '') ?? ''
})

interface Walk {
    texts: Text[]
    /** Where something stands that is not what can be read. */
    unread: Place[]
}

/** Every string under `value`; a list that no edit can step into is written as a whole. */
function* leaves(
    value: unknown,
    path: Path,
    rest: readonly (string | number)[] = []
): Generator<{ path: Path; rest: readonly (string | number)[]; source: string }> {
    if (typeof value === 'string') yield { path, rest, source: value }
    else if (isItemList(value) && rest.length === 0 && value.every((item) => keyOf(item) !== undefined)) {
        for (const item of value) yield* leaves(item, [...path, { key: keyOf(item) as string }])
    } else if (Array.isArray(value)) {
        for (const [at, each] of value.entries()) yield* leaves(each, path, [...rest, at])
    } else if (isObject(value)) {
        for (const [name, each] of Object.entries(value)) {
            if (rest.length === 0) yield* leaves(each, [...path, name])
            else yield* leaves(each, path, [...rest, name])
        }
    }
}

/** Every condition and template of a document, and where one cannot be read. */
export function walk(document: unknown): Walk {
    const out: Walk = { texts: [], unread: [] }
    /** A place that takes one text: nothing there is nothing read. */
    const one = (value: unknown, place: Omit<Text, 'source' | 'rest'>) => {
        if (value === undefined || value === null) return
        if (typeof value === 'string') out.texts.push({ ...place, rest: [], source: value })
        else out.unread.push(place)
    }
    const many = (value: unknown, place: Omit<Text, 'source' | 'rest' | 'path'>, path: Path) => {
        for (const leaf of leaves(value, path)) out.texts.push({ ...place, ...leaf })
    }
    /** The items of the list under `name`; what else stands there cannot be read. */
    const items = (of: unknown, name: string, place: Place): Item[] => {
        const list = member(of, name)
        if (list === undefined) return []
        if (!Array.isArray(list)) {
            out.unread.push(place)
            return []
        }
        if (!list.every(isObject)) out.unread.push(place)

        return list.filter(isObject)
    }
    const nowhere = (kind: OwnerKind): Owner => ({ kind, key: '', id: '', name: '', whole: true })
    const step = (item: Item) => ({ key: keyOf(item) ?? '' })

    for (const type of items(document, 'releaseTypes', {
        owner: nowhere('releaseType'),
        part: 'issueUrl'
    })) {
        one(member(member(member(type, 'enrich'), 'issues'), 'urlTemplate'), {
            owner: owner('releaseType', type, 'name', 'id'),
            part: 'issueUrl',
            path: ['releaseTypes', step(type), 'enrich', 'issues', 'urlTemplate'],
            context: 'issue.url',
            cel: false
        })
    }

    for (const action of items(document, 'actions', { owner: nowhere('action'), part: 'visible' })) {
        const whose = owner('action', action, 'label', 'id')
        const path: Path = ['actions', step(action)]

        one(member(member(action, 'availability'), 'visibleWhen'), {
            owner: whose,
            part: 'visible',
            path: [...path, 'availability', 'visibleWhen'],
            context: 'action.visibleWhen',
            cel: true
        })
        for (const input of items(action, 'inputs', { owner: whose, part: 'inputVisible' })) {
            const at: Path = [...path, 'inputs', step(input)]
            one(member(member(input, 'default'), 'expr'), {
                owner: whose,
                part: 'inputDefault',
                path: [...at, 'default', 'expr'],
                context: 'input.default',
                cel: true
            })
            one(member(input, 'visibleWhen'), {
                owner: whose,
                part: 'inputVisible',
                path: [...at, 'visibleWhen'],
                context: 'input.visibleWhen',
                cel: true
            })
            one(member(member(member(input, 'options'), 'remote'), 'url'), {
                owner: whose,
                part: 'remote',
                path: [...at, 'options', 'remote', 'url'],
                context: 'input.remoteUrl',
                cel: false
            })
        }

        const executor = member(action, 'executor')
        const kind = textOf(member(executor, 'kind'))
        // What a run does not send is not read: a kind that takes no mapping sends none.
        const mapped =
            !Object.hasOwn(EXECUTOR_CAPABILITIES, kind) ||
            EXECUTOR_CAPABILITIES[kind as ExecutorKind].mapping !== null
        if (mapped) {
            many(
                member(action, 'mapping'),
                { owner: whose, part: 'mapping', context: 'mapping', cel: false },
                [...path, 'mapping']
            )
        }

        const config = member(executor, 'config')
        const settings = {
            owner: whose,
            part: 'settings',
            context: 'executor.config',
            cel: false,
            executor
        } as const
        const at: Path = [...path, 'executor', 'config']
        if (kind === 'manual.checklist') {
            // Of a checklist, a run renders its words only.
            one(member(config, 'instructions'), { ...settings, path: [...at, 'instructions'] })
            for (const each of items(config, 'items', { owner: whose, part: 'settings' })) {
                one(member(each, 'text'), {
                    ...settings,
                    path: [...at, 'items', step(each), 'text'],
                    item: true
                })
            }
        } else {
            many(config, settings, at)
        }

        const result = member(action, 'result')
        const words = { owner: whose, part: 'result', context: 'result', cel: false } as const
        const titles = member(result, 'titles')
        for (const status of isObject(titles) ? Object.keys(titles) : []) {
            one(member(titles, status), { ...words, path: [...path, 'result', 'titles', status] })
        }
        one(member(result, 'note'), { ...words, path: [...path, 'result', 'note'] })
    }

    for (const rule of items(document, 'rules', { owner: nowhere('rule'), part: 'when' })) {
        const whose = owner('rule', rule, 'name', 'id')
        one(member(rule, 'when'), {
            owner: whose,
            part: 'when',
            path: ['rules', step(rule), 'when'],
            context: 'rule.when',
            cel: true
        })
        one(member(rule, 'reason'), {
            owner: whose,
            part: 'reason',
            path: ['rules', step(rule), 'reason'],
            context: 'rule.reason',
            cel: false
        })
    }
    for (const route of items(document, 'routing', { owner: nowhere('route'), part: 'route' })) {
        one(member(route, 'when'), {
            owner: owner('route', route, 'name', 'id'),
            part: 'route',
            path: ['routing', step(route), 'when'],
            context: 'routing.when',
            cel: true
        })
    }
    for (const card of items(document, 'cards', { owner: nowhere('card'), part: 'card' })) {
        many(
            member(card, 'blocks'),
            { owner: owner('card', card, 'event'), part: 'card', context: 'card', cel: false },
            ['cards', step(card), 'blocks']
        )
    }

    return out
}

/** What one name read is: `name` is undefined where which variable is only known when it is read. */
type Read = { name: string | undefined; fallback: boolean }

/** `project.vars.KEY`, or `project` and `project.vars` as a whole, which read any of them. */
const variableOf = (path: readonly (string | number)[]) => {
    if (path[0] !== 'project' || (path.length > 1 && path[1] !== 'vars')) return undefined

    return { name: typeof path[2] === 'string' ? path[2] : undefined }
}

const interpolations = (ast: TemplateAst) =>
    ast.parts.flatMap((part) => (part.kind === 'interpolation' ? [part] : []))

/** The variables `source` reads; undefined where it cannot be read. */
export function readsIn(source: string, context: ContextId, cel: boolean): Read[] | undefined {
    if (!allows(context, 'project')) return []

    if (cel) {
        if (!compileCel(source, context).program) return undefined

        return mentionedNames(source, context).flatMap(({ path }) => {
            const read = variableOf(path)
            return read ? [{ ...read, fallback: false }] : []
        })
    }
    const { ast } = parseTemplate(source)
    if (!ast) return undefined

    return interpolations(ast).flatMap(({ path, filters }) => {
        const read = variableOf(path)
        return read ? [{ ...read, fallback: filters.some((filter) => filter.name === 'default') }] : []
    })
}

export interface VariableUses {
    /** The texts that read each variable by name, each text once. */
    named: Map<string, Text[]>
    /** Texts that read a variable without saying which. */
    unnamed: Text[]
    /** Where what stands cannot be read, so it may read any of them. */
    unread: Place[]
}

export function variableUses(document: unknown): VariableUses {
    const { texts, unread } = walk(document)
    const named = new Map<string, Text[]>()
    const unnamed: Text[] = []

    for (const text of texts) {
        const reads = readsIn(text.source, text.context, text.cel)
        if (!reads) {
            unread.push(text)
            continue
        }
        for (const name of new Set(reads.map((read) => read.name))) {
            if (name === undefined) unnamed.push(text)
            else named.set(name, [...(named.get(name) ?? []), text])
        }
    }

    return { named, unnamed, unread }
}

/** What publishing says of a read once the variable is not there. */
export type Missing = 'stops' | 'warns' | 'silent'

const CONDITIONS: readonly Part[] = ['visible', 'inputVisible', 'when', 'route']

/** A checklist item that shows no words without the name is refused, default or not. */
function blankWithout(ast: TemplateAst, name: string) {
    return ast.parts.every((part) => {
        if (part.kind === 'text') return part.value.trim() === ''
        if (variableOf(part.path)?.name !== name) return false
        const fallback = part.filters.find((filter) => filter.name === 'default')

        return String(fallback?.args[0] ?? '').trim() === ''
    })
}

export function whenMissing(text: Text, name: string): Missing {
    if (CONDITIONS.includes(text.part)) {
        // As publishing judges it: only this name is not there.
        const { fails, reads } = judgeNames(text.source, text.context, (path, length) =>
            length === 3 && variableOf(path)?.name === name ? 'never' : 'always'
        )
        if (reads.length === 0) return 'silent'

        return fails && reads.some((read) => !read.asked) ? 'stops' : 'warns'
    }
    if (text.part !== 'mapping' && text.part !== 'settings') return 'warns'

    const { ast } = parseTemplate(text.source)
    if (!ast) return 'warns'
    const bare = (readsIn(text.source, text.context, false) ?? []).some(
        (read) => read.name === name && !read.fallback
    )

    return bare || (text.item && blankWithout(ast, name)) ? 'stops' : 'warns'
}

const readNames = ({ context, cel }: Text, written: string) =>
    readsIn(written, context, cel)?.map((read) => read.name)

const put = (written: string, at: number, from: string, to: string) =>
    written.slice(0, at) + to + written.slice(at + from.length)

/**
 * Where the name `from` is written in `text` as a read of it; undefined where the text cannot be read. Each
 * place is tried by itself: it is a read where the parser then finds one more of another name and one fewer of
 * `from`, so the same letters written as text are not one.
 */
function placesOf(text: Text, from: string): number[] | undefined {
    const { source, cel } = text
    const before = readNames(text, source)
    if (!before || !from) return undefined
    // As long as the name, so that no text grows past what is read.
    const probe = from.slice(0, -1) + (from.endsWith('Z') ? 'Y' : 'Z')
    const of = (names: readonly (string | undefined)[], name: string) =>
        names.filter((each) => each === name).length
    // Of a template only what stands between `{{` and `}}` reads anything.
    const spans = cel
        ? [{ start: 0, end: source.length }]
        : interpolations(parseTemplate(source).ast as TemplateAst).map((part) => part.range)

    const places: number[] = []
    for (const { start, end } of spans) {
        for (let at = source.indexOf(from, start); at >= 0 && at < end; at = source.indexOf(from, at + 1)) {
            const tried = readNames(text, put(source, at, from, probe))
            if (
                tried &&
                of(tried, from) === of(before, from) - 1 &&
                of(tried, probe) === of(before, probe) + 1
            ) {
                places.push(at)
            }
        }
    }

    return places
}

/** `text` with `to` at `places`; undefined where it would then not read `to` wherever it read `from`. */
function written(text: Text, places: readonly number[] | undefined, from: string, to: string) {
    const before = places && readNames(text, text.source)
    if (!places || !before) return undefined
    // A read whose name is not written as it is, as with escapes, has no place to write another.
    if (places.length !== before.filter((name) => name === from).length) return undefined
    // From the end, so that the places before stay where they were found.
    const out = places.reduceRight((source, at) => put(source, at, from, to), text.source)
    const after = readNames(text, out)
    const meant = before.map((name) => (name === from ? to : name))

    return after && after.length === meant.length && after.every((name, at) => name === meant[at])
        ? out
        : undefined
}

/** `text` reading `to` wherever it reads `from`, with nothing else in it changed. */
export const renamed = (text: Text, from: string, to: string) => written(text, placesOf(text, from), from, to)

/** `value` with `text` at `rest`, the rest of it shared. */
function withText(value: unknown, rest: Text['rest'], text: string): unknown {
    const [step, ...more] = rest
    if (step === undefined) return text
    if (Array.isArray(value)) {
        return value.map((each, at) => (at === step ? withText(each, more, text) : each))
    }
    const object = value as Record<string, unknown>

    return { ...object, [step]: withText(object[step], more, text) }
}

export interface Rewrite {
    /** What to write, each where an edit of the draft puts it. */
    edits: { path: Path; value: unknown }[]
    /** The reads that stay as they are, to be changed by hand. */
    left: Text[]
}

/**
 * What renaming `from` writes in the texts that read it, for whatever new name. Where each text reads the
 * name is found once, so that judging a name as it is typed reads each text once and no more.
 */
export function renamer(document: unknown, texts: readonly Text[], from: string) {
    // In a list that no edit can step into, as one with an odd item, nothing is written from here.
    const found = texts.map((text) => ({
        text,
        places: fits(document, text.path) ? placesOf(text, from) : undefined
    }))

    return (to: string): Rewrite => {
        const edits = new Map<string, Rewrite['edits'][number]>()
        const left: Text[] = []

        for (const { text, places } of found) {
            const out = written(text, places, from, to)
            if (out === undefined) {
                left.push(text)
                continue
            }
            // Texts of one list are written together.
            const at = JSON.stringify(text.path.map((step) => (typeof step === 'string' ? step : [step.key])))
            const value = edits.get(at)?.value ?? valueAt(document, text.path)
            edits.set(at, { path: text.path, value: withText(value, text.rest, out) })
        }

        return { edits: [...edits.values()], left }
    }
}
