// SPDX-License-Identifier: Apache-2.0
// The fields an action asks for, on the confirm page. `POST /runs` checks every value, so this only turns
// what a control holds into the type the field takes. An empty control sends nothing.

import { rfc3339 } from '@grantgate/config-model'
import type { Words } from '@grantgate/words'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import type { LinkInput, RunInputs } from '../api.ts'
import { i18n } from '../i18n.ts'
import { IssueMessage } from '../said.tsx'

/** What the controls hold, by field key. */
export type Filled = Record<string, string | string[]>

export interface InputIssue {
    pointer: string
    message: string
    /** There where the server wrote the issue, and not this page. */
    code?: string
    words?: Words
}

/**
 * The types this page has a control for. A list of its own: a type made runnable later is said not to be
 * filled in here until it has a control, rather than given a plain box.
 */
export const DRAWN = new Set(['text', 'textarea', 'number', 'boolean', 'select', 'multiselect', 'datetime'])
const CHOICES = new Set(['select', 'multiselect'])
const BOX = 'input mt-1'

/** Whether the page has something to fill the field with. */
const drawn = (field: LinkInput) =>
    field.supported && DRAWN.has(field.type) && (!CHOICES.has(field.type) || field.options.length > 0)

/** The fields that stop the action from being run here, whatever is filled in. */
export const blocking = (fields: LinkInput[]) =>
    fields.filter((field) => !field.conditional && (!field.supported || (field.required && !drawn(field))))

/** What a control holds of the choices offered now: a configuration published since may offer others. */
function offered(field: LinkInput, value: string | string[] | undefined) {
    if (!CHOICES.has(field.type) || value === undefined) return value

    const among = new Set(field.options.map((option) => option.value))

    if (Array.isArray(value)) return value.filter((item) => among.has(item))

    return among.has(value) ? value : ''
}

/** Whether the clock of a page can read it: a control also takes a year of five digits. */
const isMoment = (value: string) => !Number.isNaN(new Date(value).getTime())

/** A timestamp as a `datetime-local` control holds it: this device's time, without a zone. */
function localTime(value: string): string {
    if (!isMoment(value)) return ''

    const at = new Date(value)

    return new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 19)
}

/** The configured defaults, as the controls hold them. */
export function initialValues(fields: LinkInput[]): Filled {
    return Object.fromEntries(
        fields.flatMap((field): Array<[string, string | string[]]> => {
            const value = field.default

            if (value === null) return []

            // A yes-or-no default that is neither shows as not set, so it must not be sent as a no.
            if (field.type === 'boolean' && typeof value !== 'boolean') return []

            if (Array.isArray(value)) return [[field.key, value]]

            return [[field.key, field.type === 'datetime' ? localTime(String(value)) : String(value)]]
        })
    )
}

/** What `POST /runs` takes, or nothing when every control is empty. */
export function inputValues(fields: LinkInput[], touched: Filled): RunInputs | undefined {
    const filled = { ...initialValues(fields), ...touched }
    const values: RunInputs = {}

    for (const field of fields.filter(drawn)) {
        const value = offered(field, filled[field.key])

        if (field.type === 'multiselect') {
            if (Array.isArray(value) && value.length > 0) values[field.key] = value
        } else if (typeof value === 'string' && value !== '') {
            if (field.type === 'number') values[field.key] = Number(value)
            else if (field.type === 'boolean') values[field.key] = value === 'true'
            else if (field.type !== 'datetime') values[field.key] = value
            // A configured moment left alone goes as written, when the server takes it as written: the
            // control holds local time, to the second. Any other goes as the control shows it.
            else if (!Object.hasOwn(touched, field.key) && rfc3339.safeParse(field.default).success) {
                values[field.key] = String(field.default)
            } else if (isMoment(value)) values[field.key] = new Date(value).toISOString()
        }
    }

    return Object.keys(values).length > 0 ? values : undefined
}

export const pointerOf = (field: LinkInput) => `/inputs/${field.key}`

/** The moments the page cannot read, said beside their fields before anything is sent. */
export function unreadable(fields: LinkInput[], filled: Filled): InputIssue[] {
    return fields.filter(drawn).flatMap((field) => {
        const value = filled[field.key]

        if (field.type !== 'datetime' || typeof value !== 'string' || value === '' || isMoment(value)) {
            return []
        }

        return [
            {
                pointer: pointerOf(field),
                message: i18n.getFixedT(null, 'operate')('press.notAMoment')
            }
        ]
    })
}

export function InputFields({
    fields,
    filled,
    issues,
    onFill
}: {
    fields: LinkInput[]
    filled: Filled
    issues: InputIssue[]
    onFill: (key: string, value: string | string[]) => void
}) {
    const { t } = useTranslation('operate')
    const id = useId()

    return fields.map((field) => {
        const wrong = issues.filter((issue) => issue.pointer === pointerOf(field))
        const noteId = `${id}-${field.key}`
        const controlId = `${noteId}-control`
        const control = {
            id: controlId,
            name: field.key,
            'aria-describedby': noteId,
            'aria-invalid': wrong.length > 0 || undefined
        }
        const note = (
            <div id={noteId}>
                {field.help && <p>{field.help}</p>}
                {field.conditional && <p>{t('press.leaveEmpty')}</p>}
                {wrong.map((issue) => (
                    <p key={issue.message} className="text-fail">
                        <IssueMessage issue={issue} />
                    </p>
                ))}
            </div>
        )
        const name = `${field.label}${field.required && !field.conditional ? t('press.required') : ''}`
        const value = offered(field, filled[field.key])
        const text = typeof value === 'string' ? value : ''
        const chosen = Array.isArray(value) ? value : []
        const fill = (event: { target: { value: string } }) => onFill(field.key, event.target.value)

        if (!drawn(field)) {
            return (
                <div key={field.key} className="text-sm">
                    <p>{t('press.cannotFill', { name })}</p>
                    {note}
                </div>
            )
        }

        if (field.type === 'multiselect') {
            return (
                <fieldset key={field.key} className="text-sm" aria-describedby={noteId}>
                    <legend>{name}</legend>
                    {field.options.map((option) => (
                        <label key={option.value} className="flex gap-2">
                            <input
                                type="checkbox"
                                name={field.key}
                                value={option.value}
                                checked={chosen.includes(option.value)}
                                onChange={(event) =>
                                    onFill(
                                        field.key,
                                        event.target.checked
                                            ? [...chosen, option.value]
                                            : chosen.filter((item) => item !== option.value)
                                    )
                                }
                            />
                            {option.label}
                        </label>
                    ))}
                    {note}
                </fieldset>
            )
        }

        // Yes or no is a list too: an unticked box could not say "not answered".
        const options =
            field.type === 'boolean'
                ? [
                      { value: 'true', label: t('press.yes') },
                      { value: 'false', label: t('press.no') }
                  ]
                : field.options

        return (
            <div key={field.key} className="text-sm">
                <label htmlFor={controlId} className="label block">
                    {name}
                </label>
                {field.type === 'textarea' ? (
                    <textarea {...control} value={text} onChange={fill} className={BOX} />
                ) : field.type === 'select' || field.type === 'boolean' ? (
                    <select {...control} value={text} onChange={fill} className={BOX}>
                        <option value="">{t('press.notSet')}</option>
                        {options.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                    </select>
                ) : (
                    <input
                        {...control}
                        type={
                            field.type === 'number'
                                ? 'number'
                                : field.type === 'datetime'
                                  ? 'datetime-local'
                                  : 'text'
                        }
                        // The server holds the field's own step; the browser's would refuse 1.5 by itself.
                        step={field.type === 'number' ? 'any' : undefined}
                        autoComplete="off"
                        value={text}
                        onChange={fill}
                        className={BOX}
                    />
                )}
                {field.type === 'datetime' && <p>{t('press.deviceZone')}</p>}
                {note}
            </div>
        )
    })
}
