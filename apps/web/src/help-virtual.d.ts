// SPDX-License-Identifier: Apache-2.0
// What vite.config.ts makes of apps/docs/src/content/help, one module for each language.

declare module 'virtual:grant-help/*' {
    const texts: import('./help-markdown.ts').HelpTexts
    export default texts
}
