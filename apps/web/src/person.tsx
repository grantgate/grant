// SPDX-License-Identifier: Apache-2.0
// Who is signed in, at the foot of the menu: the theme, and signing out.

import { Button } from '@grantgate/ui'
import { useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useRouter } from '@tanstack/react-router'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFor, type Me } from './api.ts'
import { LocaleSwitch } from './locale-switch.tsx'
import { useAskAgainWhenRefused } from './org-gate.tsx'
import { chooseTheme, useTheme } from './theme.ts'
import { ErrorNote } from './ui.tsx'

const THEMES = [
    ['light', 'theme.light'],
    ['dark', 'theme.dark'],
    ['system', 'theme.system']
] as const

export function Person({ user }: { user: Me['user'] }) {
    const { t } = useTranslation()
    const id = useId()
    const menu = useRef<HTMLDivElement>(null)
    const theme = useTheme()
    const router = useRouter()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const askAgain = useAskAgainWhenRefused()
    const [failed, setFailed] = useState<unknown>(null)
    const [busy, setBusy] = useState(false)
    const name = user.name || user.email
    // By code point: a letter or a sign outside the basic plane is two units of a string.
    const initials = name
        .split(' ')
        .flatMap((word) => [...word].slice(0, 1))
        .slice(0, 2)
        .join('')
        .toUpperCase()

    /** Asks what the page asks before it is left, about unsaved edits, without leaving it yet. */
    const mayLeave = async () => {
        const { history } = router
        const currentLocation = history.location
        const nextLocation = { ...currentLocation, href: '/login', pathname: '/login', search: '', hash: '' }

        for (const { blockerFn } of history._getBlockers()) {
            if (await blockerFn({ currentLocation, nextLocation, action: 'PUSH' })) return false
        }

        return true
    }

    const signOut = async () => {
        setFailed(null)

        // Asked before the session ends: it cannot be given back to someone who then stays.
        if (!(await mayLeave())) return

        setBusy(true)
        try {
            await apiFor(undefined, user.id).signOut()
        } catch (caught) {
            askAgain(caught)
            return setFailed(caught)
        } finally {
            setBusy(false)
        }

        // Not asked a second time. Away from the page first, which would say that its session ended.
        await navigate({ to: '/login', ignoreBlocker: true })
        await queryClient.resetQueries()
    }

    return (
        <>
            <button type="button" className="side__foot" popoverTarget={id} title={name}>
                <span className="face" aria-hidden="true">
                    {initials}
                </span>
                <span className="side__label">{name}</span>
            </button>
            <div ref={menu} id={id} popover="auto" className="person">
                <p className="help">{user.email}</p>
                <fieldset>
                    <legend className="label">{t('theme.label')}</legend>
                    <div className="seg">
                        {THEMES.map(([value, label]) => (
                            <label key={value}>
                                <input
                                    type="radio"
                                    name={id}
                                    value={value}
                                    checked={theme === value}
                                    onChange={() => chooseTheme(value)}
                                />
                                {t(label)}
                            </label>
                        ))}
                    </div>
                </fieldset>
                <LocaleSwitch />
                <Link to="/organizations" className="underline" onClick={() => menu.current?.hidePopover?.()}>
                    {t('person.organizationsAccount')}
                </Link>
                <Button onClick={signOut} busy={busy}>
                    {t('person.signOut')}
                </Button>
                <ErrorNote error={failed} />
            </div>
        </>
    )
}
