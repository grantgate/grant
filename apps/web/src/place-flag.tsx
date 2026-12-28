// SPDX-License-Identifier: Apache-2.0
// The label of a place, with what its icons mean said in the language of the page.

import { PlaceFlag as Flag, type PlaceFlagProps } from '@grantgate/ui'
import { useTranslation } from 'react-i18next'

export function PlaceFlag(props: Omit<PlaceFlagProps, 'words'>) {
    const { t } = useTranslation()

    return <Flag {...props} words={{ protected: t('place.protected'), frozen: t('place.frozen') }} />
}
