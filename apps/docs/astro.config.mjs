// SPDX-License-Identifier: Apache-2.0
import starlight from '@astrojs/starlight'
import { defineConfig } from 'astro/config'

export default defineConfig({
    site: 'https://docs.grantgate.dev',
    integrations: [
        starlight({
            title: 'Grant',
            defaultLocale: 'root',
            locales: {
                root: { label: 'English', lang: 'en' },
                th: { label: 'ไทย', lang: 'th' }
            },
            sidebar: [
                { label: 'Start here', items: ['index', 'passkeys'] },
                { label: 'Conditions and templates', items: ['expressions', 'templates'] },
                {
                    label: 'Connectors',
                    items: ['connectors/github', 'connectors/google-chat', 'connectors/http']
                },
                { label: 'Chat', items: ['run-cards'] },
                { label: 'Moving to Grant', items: ['older-release-route'] }
            ]
        })
    ]
})
