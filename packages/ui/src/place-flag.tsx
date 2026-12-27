// SPDX-License-Identifier: Apache-2.0
import type { ColorToken } from '@grantgate/config-model'
import { ShieldIcon, SnowflakeIcon } from './icons/icons.tsx'

export interface PlaceFlagProps {
    name: string
    color: ColorToken
    protected?: boolean
    frozen?: boolean
}

/** The small label of a place: a shield when protected, hatching and a snowflake when frozen. */
export function PlaceFlag({ name, color, protected: guarded, frozen }: PlaceFlagProps) {
    return (
        <span className={frozen ? 'flag flag--shut' : 'flag'} data-place={color}>
            {guarded && <ShieldIcon />}
            {name}
            {frozen && <SnowflakeIcon />}
            {guarded && <span className="sr">, protected</span>}
            {frozen && <span className="sr">, frozen</span>}
        </span>
    )
}
