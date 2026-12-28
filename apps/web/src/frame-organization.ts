// SPDX-License-Identifier: Apache-2.0
// How a page tells the frame around it which organization it opened in. The two differ once another tab
// switches: the frame's menu leads to the organization worked in now, and its breadcrumbs name the page's.

import { createContext } from 'react'

export interface FrameOrganization {
    id: string
    name: string
    /** Who the page opened for; the palette asks nothing of it for someone else. */
    viewer?: string
}

export const TellFrame = createContext<(organization: FrameOrganization | undefined) => void>(() => {})
