// SPDX-License-Identifier: Apache-2.0
// Icons are decoration: whatever one says is also said in words beside it. The outlines are from Lucide
// (ISC, LICENSE-lucide.txt), but for the mark, the gates and the stamp glyphs, which are Grant's own.

import type { ReactNode } from 'react'

function Icon({ children, gate }: { children: ReactNode; gate?: boolean }) {
    return (
        <svg className={gate ? 'i i--gate' : 'i'} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            {children}
        </svg>
    )
}

export const ShieldIcon = () => (
    <Icon>
        <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
        <path d="m9 12 2 2 4-4" />
    </Icon>
)

export const SnowflakeIcon = () => (
    <Icon>
        <path d="m10 20-1.25-2.5L6 18M10 4 8.75 6.5 6 6m8 14 1.25-2.5L18 18M14 4l1.25 2.5L18 6" />
        <path d="m17 21-3-6h-4m7-12-3 6 1.5 3M2 12h6.5L10 9m10 1-1.5 2 1.5 2" />
        <path d="M22 12h-6.5L14 15M4 10l1.5 2L4 14m3 7 3-6-1.5-3M7 3l3 6h4" />
    </Icon>
)

export const SearchIcon = () => (
    <Icon>
        <path d="m21 21-4.34-4.34" />
        <circle cx="11" cy="11" r="8" />
    </Icon>
)

export const CopyIcon = () => (
    <Icon>
        <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
        <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </Icon>
)

export const ErrorIcon = () => (
    <Icon>
        <circle cx="12" cy="12" r="10" />
        <path d="M12 8v4m0 4h.01" />
    </Icon>
)

export const WarnIcon = () => (
    <Icon>
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4m0 4h.01" />
    </Icon>
)

export const InfoIcon = () => (
    <Icon>
        <circle cx="12" cy="12" r="10" />
        <path d="M12 16v-4m0-4h.01" />
    </Icon>
)

export const ArrowIcon = () => (
    <Icon>
        <path d="M5 12h14m-7-7 7 7-7 7" />
    </Icon>
)

/** For a link that leads away from Grant. */
export const OutIcon = () => (
    <Icon>
        <path d="M7 7h10v10M7 17 17 7" />
    </Icon>
)

export const RunsIcon = () => (
    <Icon>
        <path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />
    </Icon>
)

/** Where something was asked from: the web, a chat, the API or an agent. */
export const GlobeIcon = () => (
    <Icon>
        <circle cx="12" cy="12" r="10" />
        <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20" />
    </Icon>
)

export const ChatIcon = () => (
    <Icon>
        <path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" />
    </Icon>
)

export const CodeIcon = () => (
    <Icon>
        <path d="m16 18 6-6-6-6M8 6l-6 6 6 6" />
    </Icon>
)

export const AgentIcon = () => (
    <Icon>
        <rect width="16" height="12" x="4" y="8" rx="2" />
        <path d="M12 8V4H8M2 14h2m16 0h2m-7-1v2m-6-2v2" />
    </Icon>
)

export const ProjectsIcon = () => (
    <Icon>
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </Icon>
)

export const ConnectionsIcon = () => (
    <Icon>
        <path d="M12 22v-5" />
        <path d="M15 8V2" />
        <path d="M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z" />
        <path d="M9 8V2" />
    </Icon>
)

export const TokensIcon = () => (
    <Icon>
        <path d="M12.4 2.7a2.5 2.5 0 0 1 3.4 0l5.5 5.5a2.5 2.5 0 0 1 0 3.4l-3.7 3.7a2.5 2.5 0 0 1-3.4 0L8.7 9.8a2.5 2.5 0 0 1 0-3.4z" />
        <path d="m14 7 3 3" />
        <path d="m9.4 10.6-6.814 6.814A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814" />
    </Icon>
)

export const MembersIcon = () => (
    <Icon>
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
        <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </Icon>
)

export const PasskeyIcon = () => (
    <Icon>
        <path d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4" />
        <path d="M14 13.12c0 2.38 0 6.38-1 8.88" />
        <path d="M17.29 21.02c.12-.6.43-2.3.5-3.02" />
        <path d="M2 12a10 10 0 0 1 18-6" />
        <path d="M2 16h.01" />
        <path d="M21.8 16c.2-2 .131-5.354 0-6" />
        <path d="M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2" />
        <path d="M8.65 22c.21-.66.45-1.32.57-2" />
        <path d="M9 6.8a6 6 0 0 1 9 5.2v2" />
    </Icon>
)

export const ReleasesIcon = () => (
    <Icon>
        <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
        <circle cx="7.5" cy="7.5" r=".5" fill="currentColor" />
    </Icon>
)

export const ConfigureIcon = () => (
    <Icon>
        <path d="M10 5H3" />
        <path d="M12 19H3" />
        <path d="M14 3v4" />
        <path d="M16 17v4" />
        <path d="M21 12h-9" />
        <path d="M21 19h-5" />
        <path d="M21 5h-7" />
        <path d="M8 10v4" />
        <path d="M8 12H3" />
    </Icon>
)

export const ActionsIcon = () => (
    <Icon>
        <path d="M15.914 4a1.5 1.5 0 0 0-2.474-1.561l-9 9A1.5 1.5 0 0 0 5.5 14h4.002a.5.5 0 0 1 .471.666L8.086 20a1.5 1.5 0 0 0 2.475 1.56l9-9A1.5 1.5 0 0 0 18.5 10h-3.997a.5.5 0 0 1-.472-.667z" />
    </Icon>
)

export const RulesIcon = () => (
    <Icon>
        <path d="M12 13v8" />
        <path d="M12 3v3" />
        <path d="M2.354 10.354a1.207 1.207 0 0 1 0-1.708l2.06-2.06A2 2 0 0 1 5.828 6h12.344a2 2 0 0 1 1.414.586l2.06 2.06a1.207 1.207 0 0 1 0 1.708l-2.06 2.06a2 2 0 0 1-1.414.586H5.828a2 2 0 0 1-1.414-.586z" />
    </Icon>
)

export const ReleaseTypesIcon = () => (
    <Icon>
        <path d="M8.3 10a.7.7 0 0 1-.626-1.079L11.4 3a.7.7 0 0 1 1.198-.043L16.3 8.9a.7.7 0 0 1-.572 1.1Z" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <circle cx="17.5" cy="17.5" r="3.5" />
    </Icon>
)

export const SendIcon = () => (
    <Icon>
        <path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z" />
        <path d="m21.854 2.147-10.94 10.939" />
    </Icon>
)

export const VariablesIcon = () => (
    <Icon>
        <path d="M8 21s-4-3-4-9 4-9 4-9" />
        <path d="M16 3s4 3 4 9-4 9-4 9" />
        <path d="m15 9-6 6" />
        <path d="m9 9 6 6" />
    </Icon>
)

export const PlusIcon = () => (
    <Icon>
        <path d="M5 12h14" />
        <path d="M12 5v14" />
    </Icon>
)

export const UpIcon = () => (
    <Icon>
        <path d="m5 12 7-7 7 7" />
        <path d="M12 19V5" />
    </Icon>
)

export const DownIcon = () => (
    <Icon>
        <path d="M12 5v14" />
        <path d="m19 12-7 7-7-7" />
    </Icon>
)

export const ExportIcon = () => (
    <Icon>
        <path d="M12 3v12" />
        <path d="m17 8-5-5-5 5" />
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    </Icon>
)

export const MenuIcon = () => (
    <Icon>
        <path d="M4 5h16" />
        <path d="M4 12h16" />
        <path d="M4 19h16" />
    </Icon>
)

export const CloseIcon = () => (
    <Icon>
        <path d="M18 6 6 18" />
        <path d="m6 6 12 12" />
    </Icon>
)

export const HelpIcon = () => (
    <Icon>
        <circle cx="12" cy="12" r="10" />
        <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
        <path d="M12 17h.01" />
    </Icon>
)

export const SwitchIcon = () => (
    <Icon>
        <path d="m7 15 5 5 5-5" />
        <path d="m7 9 5-5 5 5" />
    </Icon>
)

export const StarIcon = () => (
    <Icon>
        <path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.12 2.12 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.12 2.12 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.12 2.12 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.12 2.12 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.12 2.12 0 0 0 1.597-1.16z" />
    </Icon>
)

export const ApprovalsIcon = () => (
    <Icon>
        <path d="m21 17-2.156-1.868A.5.5 0 0 0 18 15.5v.5a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1c0-2.545-3.991-3.97-8.5-4a1 1 0 0 0 0 5c4.153 0 4.745-11.295 5.708-13.5a2.5 2.5 0 1 1 3.31 3.284" />
        <path d="M3 21h18" />
    </Icon>
)

export const LockIcon = () => (
    <Icon>
        <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
        <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </Icon>
)

/** The outline of Grant's mark, a squared G with a line running out of it, as mark.svg here draws it. */
export const MARK_PATH = 'M0 2H20V6H4V18H16V14H8V10H24V14H20V22H0z'

export const MarkIcon = () => (
    <svg className="mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d={MARK_PATH} fill="currentColor" />
    </svg>
)

const GATES = {
    open: ['M0 12h24', 'M8 2v5M8 17v5M16 2v5M16 17v5'],
    half: ['M0 12h14M20 12h4', 'M8 2v5M8 17v5M16 2v20'],
    shut: ['M0 12h6M18 12h6', 'M8 2v20M16 2v20']
}

/** The gate before a place: open, waiting for one more thing, or shut. */
export function GateIcon({ state }: { state: keyof typeof GATES }) {
    const [rail, posts] = GATES[state]

    return (
        <Icon gate>
            <path d={rail} strokeWidth="2" />
            <path d={posts} strokeWidth="2.5" />
        </Icon>
    )
}

/** The glyphs cut out of the square stamp of a state, on a grid of 16. */
export const STAMP_GLYPHS = {
    pass: 'M4 8.4l2.7 2.6L12 5.4',
    fail: 'M4.8 4.8l6.4 6.4M11.2 4.8l-6.4 6.4',
    move: 'M3.5 8h8M8.4 4.8L11.6 8l-3.2 3.2',
    wait: 'M5.5 3.8v8.4M10.5 3.8v8.4',
    queue: 'M8 4.4V8l2.4 1.8',
    stop: 'M4.5 8h7',
    block: 'M5 7.4h6v4.2H5zM6.3 7.2V5.9a1.7 1.7 0 0 1 3.4 0v1.3',
    build: 'M4 11.5h8M4 8h5M4 4.5h2.5'
}
