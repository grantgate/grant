// SPDX-License-Identifier: Apache-2.0
// Run admission on D1. The suite takes minutes, so each database has a file of its own, and Vitest runs
// them side by side.
import { describe } from 'vitest'
import { harnesses } from './harness.fixtures.ts'
import { runAdmission } from './run-admission.contract.fixtures.ts'

describe.each(harnesses.filter(([name]) => name === 'd1'))('run admission on %s', runAdmission)
