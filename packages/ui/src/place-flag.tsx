// SPDX-License-Identifier: Apache-2.0
import type { ColorToken } from '@grantgate/config-model'
import { ShieldIcon, SnowflakeIcon } from './icons/icons.tsx'

export interface PlaceFlagProps {
    name: string
    color: ColorToken
    protected?: boolean
    frozen?: boolean
    /** What a screen reader says for the icons, in the language of the page. */
    words?: { protected: string; frozen: string }
}

/** The small label of a place: a shield when protected, hatching and a snowflake when frozen. */
export function PlaceFlag({
    name,
    color,
    protected: guarded,
    frozen,
    words = { protected: 'protected', frozen: 'frozen' }
}: PlaceFlagProps) {
    return (
        <span className={frozen ? 'flag flag--shut' : 'flag'} data-place={color}>
            {guarded && <ShieldIcon />}
            {name}
            {frozen && <SnowflakeIcon />}
            {guarded && <span className="sr">, {words.protected}</span>}
            {frozen && <span className="sr">, {words.frozen}</span>}
        </span>
    )
}
