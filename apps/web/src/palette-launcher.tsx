// SPDX-License-Identifier: Apache-2.0
// The button and the keys of the command palette: what the frame holds all the time. The palette itself is a
// chunk, asked for on the first opening; nothing the pages of rules read comes into the first load with it.

import { Button, SearchIcon } from '@grantgate/ui'
import { type ComponentType, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Me } from './api.ts'
import type { FrameOrganization } from './frame-organization.ts'

export interface PaletteProps {
    me: Me
    project: string | undefined
    organization: FrameOrganization | undefined
    onClose: () => void
}

export type PaletteLoad = () => Promise<ComponentType<PaletteProps>>

const loadChunk: PaletteLoad = () => import('./palette.tsx').then((module) => module.CommandPalette)

/** Whether the keys say Command rather than Control. */
export const usesCommand = () =>
    /Mac|iPhone|iPad|iPod/.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || '')

export function PaletteLauncher({
    me,
    project,
    organization,
    load = loadChunk
}: {
    me: Me
    project: string | undefined
    organization: FrameOrganization | undefined
    /** The chunk loader, a parameter so a failed import can be tested as it is. */
    load?: PaletteLoad
}) {
    const [open, setOpen] = useState(false)
    const [loaded, setLoaded] = useState<ComponentType<PaletteProps> | null>(null)
    const [loading, setLoading] = useState(false)
    const [slow, setSlow] = useState(false)
    const [failed, setFailed] = useState(false)
    const { t } = useTranslation()
    const before = useRef<HTMLElement | null>(null)
    const asking = useRef(false)
    const hint = usesCommand() ? '⌘ K' : 'Ctrl K'
    const Loaded = loaded

    const close = () => setOpen(false)
    const begin = useCallback(() => {
        if (open || loading || asking.current || globalThis.document.querySelector('dialog[open]')) return
        before.current = globalThis.document.activeElement as HTMLElement | null
        asking.current = true
        setFailed(false)
        if (loaded) {
            asking.current = false
            setOpen(true)

            return
        }
        setLoading(true)
        void load().then(
            (Palette) => {
                asking.current = false
                setLoading(false)
                setLoaded(() => Palette)
                before.current = globalThis.document.activeElement as HTMLElement | null
                setOpen(true)
            },
            () => {
                // Some browsers keep a failed module record, some do not: Try again asks for the chunk once more.
                asking.current = false
                setLoading(false)
                setFailed(true)
                setOpen(false)
            }
        )
    }, [open, loading, loaded, load])

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (
                !(event.metaKey || event.ctrlKey) ||
                event.altKey ||
                event.shiftKey ||
                event.key.toLowerCase() !== 'k' ||
                event.isComposing
            ) {
                return
            }
            if (open || loading || globalThis.document.querySelector('dialog[open]')) return
            event.preventDefault()
            if (loaded) {
                before.current = globalThis.document.activeElement as HTMLElement | null
                setOpen(true)
            } else begin()
        }

        globalThis.document.addEventListener('keydown', onKey)
        return () => globalThis.document.removeEventListener('keydown', onKey)
    }, [open, loading, loaded, begin])

    // A load that is taking its time says so; a quick one does not make the page flash.
    useEffect(() => {
        if (!loading) {
            setSlow(false)

            return
        }
        const timer = setTimeout(() => setSlow(true), 200)

        return () => clearTimeout(timer)
    }, [loading])

    // A modal dialog gives the focus back when it closes; this keeps that true where that is not done.
    useEffect(() => {
        if (!open) before.current?.focus()
    }, [open])

    return (
        <>
            <div className="palette__seat">
                <button
                    type="button"
                    className="palette__open"
                    // The keys are words on the button too, so its name holds them (WCAG 2.5.3).
                    aria-label={t('palette.searchOrGoKeys', { keys: hint })}
                    aria-haspopup="dialog"
                    aria-busy={loading || undefined}
                    onClick={begin}
                >
                    <SearchIcon />
                    <span className="palette__open-label">{t('palette.searchOrGo')}</span>
                    <kbd>{hint}</kbd>
                </button>
                {loading && slow && (
                    <p className="palette__note soft small" role="status">
                        {t('palette.loadingSearch')}
                    </p>
                )}
                {failed && (
                    <div className="palette__note" role="alert">
                        <p className="soft small">{t('palette.loadFailed')}</p>
                        <Button size="s" onClick={begin}>
                            {t('palette.tryAgain')}
                        </Button>
                    </div>
                )}
            </div>
            {open && Loaded && (
                <Loaded me={me} project={project} organization={organization} onClose={close} />
            )}
        </>
    )
}
