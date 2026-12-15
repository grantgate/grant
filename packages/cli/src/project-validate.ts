// SPDX-License-Identifier: Apache-2.0

import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import {
    type ConfigIssue,
    EXPORT_KINDS,
    parseConfig,
    readExport,
    validateReferences
} from '@grantgate/config-model'

// Match the import request limit and leave room for JSON indentation.
const MAX_FILE_BYTES = 4 * 1024 * 1024
const MAX_DISPLAYED_ISSUES = 50

type ProjectFile = { text: string } | { error: string }

async function readProjectFile(path: string): Promise<ProjectFile> {
    try {
        // Do not wait for a writer if the path points to a FIFO.
        const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
        try {
            const stat = await file.stat()
            if (!stat.isFile()) return { error: 'Choose a regular JSON file.' }
            const tooBig = { error: `Use a JSON file no larger than ${MAX_FILE_BYTES / 1024} KiB.` }
            if (stat.size > MAX_FILE_BYTES) return tooBig
            const bytes = Buffer.alloc(MAX_FILE_BYTES + 1)
            let length = 0
            while (length < bytes.length) {
                const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
                if (!bytesRead) break
                length += bytesRead
            }
            if (length > MAX_FILE_BYTES) return tooBig
            try {
                return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)) }
            } catch {
                return { error: 'Save the project file as UTF-8 JSON.' }
            }
        } finally {
            await file.close()
        }
    } catch {
        return { error: 'Could not read the project file. Check its path and read permissions.' }
    }
}

// These are schema field names, never values from the document. Dynamic keys are not displayed.
const PATH_FIELDS = new Set(
    (
        'kind exportVersion grantVersion document schemaVersion project slug name environments releaseTypes ' +
        'actions availability releaseStatuses visibleWhen inputs executor config mapping variables secrets ' +
        'sources channels routing cards blocks placeholders default options key id status policies guards ' +
        'detection matching type releaseSource channels channel target connection rules then when appliesTo'
    ).split(' ')
)

function diagnosticLocation(issue: ConfigIssue): string {
    const path = issue.pointer
        .slice(-20)
        .map((part) =>
            typeof part === 'number' ? `[${part}]` : PATH_FIELDS.has(part) ? `.${part}` : '.[key]'
        )
        .join('')
    return `${issue.pointer.length > 20 ? '$…' : '$'}${path}`
}

export async function validateProjectFile(
    path: string,
    io: { out(line: string): void; err(line: string): void }
): Promise<number> {
    const file = await readProjectFile(path)
    if ('error' in file) {
        io.err(file.error)
        return 1
    }
    let raw: unknown
    try {
        raw = JSON.parse(file.text)
    } catch {
        io.err('error CFG-100 at $: Invalid JSON. Fix the JSON syntax and try again.')
        return 1
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        io.err('error CFG-100 at $: A project file must contain a JSON object.')
        return 1
    }
    const kind = (raw as { kind?: unknown }).kind
    const isExport =
        Object.hasOwn(raw, 'exportVersion') ||
        Object.hasOwn(raw, 'document') ||
        EXPORT_KINDS.some((value) => value === kind)
    let issues: ConfigIssue[]
    let validDocument: boolean
    try {
        const exported = isExport ? readExport(raw) : undefined
        const parsed = exported ? exported.parsed : parseConfig(raw)
        issues = [...(exported?.issues ?? parsed?.issues ?? [])]
        if (parsed?.config) {
            for (const issue of validateReferences(parsed.config, {
                requireBound: !isExport,
                allowLegacyFreezeCron: isExport
            })) {
                issues.push(exported ? { ...issue, pointer: ['document', ...issue.pointer] } : issue)
            }
        }
        validDocument = parsed?.config !== undefined
    } catch {
        io.err('error CFG-100 at $: Could not validate this project file. Check its document and try again.')
        return 1
    }
    const errors = issues.filter(({ severity }) => severity === 'error')
    const warnings = issues.filter(({ severity }) => severity === 'warning')
    for (const issue of [...errors, ...warnings].slice(0, MAX_DISPLAYED_ISSUES)) {
        // Some server diagnostics interpolate values from the document. Print only the code and location.
        io.err(`${issue.severity} ${issue.code} at ${diagnosticLocation(issue)}`)
    }
    if (issues.length > MAX_DISPLAYED_ISSUES) {
        io.err(`${issues.length - MAX_DISPLAYED_ISSUES} additional diagnostics omitted.`)
    }
    if (!validDocument || errors.length) {
        io.err('Correct the listed fields in the project file and run the check again.')
        return 1
    }

    io.out('Project file passed local schema and reference checks.')
    io.out(
        'Not checked: card blocks, expressions, templates, database storage, connections, and organization policy.'
    )
    return 0
}
