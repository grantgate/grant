// SPDX-License-Identifier: Apache-2.0
import { readFile } from 'node:fs/promises'
import starlight from '@astrojs/starlight'
import { PROJECT_CONFIG_SCHEMA_ID, projectConfigJsonSchemaText } from '@grantgate/config-model'
import { defineConfig } from 'astro/config'

/** Fails the build unless the site holds what a server serves, at the path the schema's `$id` names. */
const configSchemaCheck = {
    name: 'grant:config-schema',
    hooks: {
        'astro:build:done': async ({ dir }) => {
            const path = new URL(PROJECT_CONFIG_SCHEMA_ID).pathname
            const built = await readFile(new URL(`.${path}`, dir), 'utf8').catch(() => undefined)

            if (built !== projectConfigJsonSchemaText()) {
                const found = built === undefined ? 'has no' : 'holds another'

                throw new Error(
                    `The built site ${found} ${path}, the project configuration schema that its $id names. Make src/pages/schema write what projectConfigJsonSchemaText() gives, at that path.`
                )
            }
        }
    }
}

export default defineConfig({
    site: 'https://docs.grantgate.dev',
    integrations: [
        starlight({
            title: 'Grant',
            // The wordmark stands for the title. favicon.svg in public/ is taken without being named.
            logo: {
                light: './src/assets/wordmark-light.svg',
                dark: './src/assets/wordmark-dark.svg',
                replacesTitle: true
            },
            head: [{ tag: 'link', attrs: { rel: 'icon', href: '/favicon.ico', sizes: '32x32' } }],
            defaultLocale: 'root',
            locales: {
                root: { label: 'English', lang: 'en' },
                th: { label: 'ไทย', lang: 'th' }
            },
            sidebar: [
                { label: 'Start here', items: ['index', 'container-image', 'passkeys'] },
                { label: 'Conditions and templates', items: ['expressions', 'templates'] },
                {
                    label: 'Connectors',
                    items: ['connections', 'connectors/github', 'connectors/google-chat', 'connectors/http']
                },
                { label: 'Chat', items: ['run-cards', 'test-card'] },
                { label: 'Moving to Grant', items: ['older-release-route'] }
            ]
        }),
        configSchemaCheck
    ]
})
