// SPDX-License-Identifier: Apache-2.0
// The rules that name an action, on its page: each as its sentence, leading to where it is changed, and the way
// to a new rule with the action already in it.

import { Button, PlusIcon, WarnIcon } from '@grantgate/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { rulesOfAction } from '../action-facts.ts'
import { isItemList, keyOf, member } from '../draft-document.ts'
import { failingNote, OUTCOMES, ruleName, ruleSentence, rulesOf } from '../rule-words.ts'
import type { SectionForm } from './action-basics.tsx'
import { useBuilder } from './configure.tsx'
import { Labelled } from './labelled.tsx'
import { NewRule } from './rule-new.tsx'
import { Said, UnreadableRules } from './said.tsx'

export function RulesSection({ action, document, canEdit }: SectionForm) {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { project } = builder
    const navigate = useNavigate()
    // Kept here, and the dialog too, so that what is typed stays while editing is held.
    const [outcome, setOutcome] = useState('recommend')
    const [adding, setAdding] = useState(false)
    const written = member(document, 'rules')
    // Written as something else, on the JSON page: not to be shown as no rules.
    if (written !== undefined && !isItemList(written)) return <UnreadableRules />

    // A rule names an action by its id, which the page of one has: it is reached by it.
    const id = String(action.id ?? '')
    const all = rulesOf(document)
    const { naming, unread } = rulesOfAction(document, id)

    return (
        <div className="space-y-4">
            {naming.length === 0 ? (
                !unread && <p>{t('tester.noRuleNames')}</p>
            ) : (
                <ul className="rulerows">
                    {naming.map((rule) => {
                        const key = keyOf(rule) as string
                        const also = failingNote(rule, document, t)
                        // Two of one id, as a merge may leave: the key says which was pressed.
                        const twin = all.some((each) => keyOf(each) !== key && each.id === rule.id)

                        return (
                            <li key={key} className="rulerow">
                                <div className="rulerow__what">
                                    <div className="rulerow__name">
                                        <h3 className="h">
                                            {typeof rule.id === 'string' && rule.id !== '' ? (
                                                <Link
                                                    to="/projects/$project/configure/rules/$rule"
                                                    params={{ project, rule: rule.id }}
                                                    search={twin ? { at: key } : {}}
                                                >
                                                    {ruleName(rule, t)}
                                                </Link>
                                            ) : (
                                                ruleName(rule, t)
                                            )}
                                        </h3>
                                    </div>
                                    <p className="rulerow__says">
                                        <Said parts={ruleSentence(document, rule, t)} />
                                    </p>
                                    {also && <p className="rulerow__also">{also}</p>}
                                </div>
                            </li>
                        )
                    })}
                </ul>
            )}
            {unread > 0 && (
                <p className="fault fault--care">
                    <WarnIcon />
                    <span>
                        <Trans
                            ns="build"
                            i18nKey={naming.length > 0 ? 'tester.unreadMany' : 'tester.unreadOne'}
                            values={{ count: unread }}
                            components={{
                                link: (
                                    <Link
                                        to="/projects/$project/configure/rules"
                                        params={{ project }}
                                        className="underline"
                                    />
                                )
                            }}
                        />
                    </span>
                </p>
            )}
            {canEdit && id && (
                <div className="actform edits">
                    <Labelled label={t('tester.newRuleDoes')}>
                        {(tied) => (
                            <select
                                {...tied}
                                className="input"
                                value={outcome}
                                onChange={(event) => setOutcome(event.target.value)}
                            >
                                {OUTCOMES.map(([value]) => (
                                    <option key={value} value={value}>
                                        {t(OUTCOME_KEYS[value])}
                                    </option>
                                ))}
                            </select>
                        )}
                    </Labelled>
                    <div>
                        <Button onClick={() => setAdding(true)}>
                            <PlusIcon />
                            {t('tester.addRule')}
                        </Button>
                    </div>
                </div>
            )}
            {/* Outside what a narrow screen leaves out: hidden, it would leave the page taking nothing. */}
            {adding && (
                <NewRule
                    builder={builder}
                    // One action is recommended; the rest each take a list of them.
                    then={{ [outcome]: outcome === 'recommend' ? id : [id] }}
                    onClose={() => setAdding(false)}
                    onMade={(rule) => {
                        // Closed first, so that a second press of Create has nothing to land on.
                        setAdding(false)
                        void navigate({
                            to: '/projects/$project/configure/rules/$rule',
                            params: { project, rule }
                        })
                    }}
                />
            )}
        </div>
    )
}

const OUTCOME_KEYS = {
    recommend: 'tester.outcomeRecommend',
    warn: 'tester.outcomeWarn',
    disable: 'tester.outcomeDisable',
    hide: 'tester.outcomeHide',
    requireApproval: 'tester.outcomeApproval'
} as const
