import type { RunResult } from '../../protocol/result.ts'
import type { VerifyMutant, VerifyMutantName, VerifyResult, VerifyTest } from '../../protocol/verify.ts'
import type { Command } from '../command.ts'
import { formatLine } from '../../protocol/location.ts'
import { testTitle } from '../../protocol/run-folder.ts'
import { survivedReason, verifyMutantNames } from '../../protocol/verify.ts'
import { retestCommand } from '../../reporters/commands.ts'
import { formatDuration, plural } from '../../reporters/format.ts'
import { mutationKey } from '../../runner/mutants.ts'
import { interruptedExitCode } from '../../runner/outcome.ts'
import { listWords } from '../../shared/list-words.ts'
import { flag, parseArguments, value } from '../arguments.ts'
import { UsageError } from '../errors.ts'
import { selectionOptions } from '../selection.ts'
import { endProjectHolder, planFromArguments, runPlanOptions } from './run.ts'

const options = {
  ...runPlanOptions,
  ...selectionOptions,
  mutations: value({ placeholder: '<list>', description: `The mutants to run, such as network-fail. Default: ${verifyMutantNames.join(',')}` }),
  json: flag('Print the result as one JSON document'),
}

export const verifyCommand: Command = {
  name: 'verify',
  usage: '[files...] [options]',
  summary: 'Prove that each passing test fails when the app breaks',
  description: [
    'Runs the tests as retest run does, strict and with no retry. Then each test that passed cleanly runs again once for each mutant:',
    'network-fail answers its last write request with 500, and skip-action sends nothing for its last input step before a check.',
    'A test that still passes lets the mutant survive. A test with nothing for a mutant to break says not applicable.',
    'A mutant that never acted, or a test that then failed in a way a broken app cannot cause, is an error with no verdict.',
    'Tests on phone, Mac and Electron targets are left out. The mutants run in the mutants folder of the run folder.',
  ].join('\n'),
  options,
  notes: "Exit codes: 0 every mutant was killed or not applicable, 1 a mutant survived or a test failed its checks, 2 as for retest run, a rule's warning included, or a mutant with no verdict, 130 interrupted, 143 stopped by SIGTERM.",
  async run(args, dependencies) {
    const parsed = parseArguments(options, args)
    if (parsed.flag('json') && parsed.flag('agent')) throw new UsageError('--json prints the result alone, so it cannot go with --agent.')
    const mutations = readMutations(parsed.value('mutations'))
    // `run`'s plan reads `run`'s own flags: verify's two are taken out first.
    const plan = await planFromArguments(args.filter((arg, index) => arg !== '--json' && !arg.startsWith('--mutations') && args[index - 1] !== '--mutations'), dependencies)
    if (plan.options.apps.kind === 'config') await endProjectHolder(plan.options.apps.config.file, dependencies)
    let baseline: RunResult | undefined
    const { verifyFiles } = await import('../../runner/verify.ts')
    const keep = {
      name: 'verify',
      onEvent: () => undefined,
      onRunEnd: (result: RunResult) => {
        baseline = result
      },
    }
    const result = await verifyFiles({ ...plan.options, ...(mutations === undefined ? {} : { mutations }) }, [keep])
    dependencies.stdout.write(parsed.flag('json') ? `${JSON.stringify(result, null, 2)}\n` : verifyText(result, { baseline, runFolder: plan.runFolder }))
    // The baseline's own failure and each file that could not load, which no test explains, as `run` prints them; a
    // warned test's is printed with the test.
    const own = [baseline?.failure, ...(baseline?.files.map((file) => (file.collection === 'failed' ? file.failure : undefined)) ?? [])]
    for (const message of new Set(own.flatMap((each) => (each === undefined || each.class === 'no_assertions' ? [] : [each.message])))) dependencies.stderr.write(`error: ${message}\n`)
    return dependencies.signal.aborted ? interruptedExitCode(dependencies.signal) : result.exitCode
  },
}

function readMutations(text: string | undefined): VerifyMutantName[] | undefined {
  if (text === undefined) return undefined
  const names = text.split(',').map((name) => name.trim())
  const unknown = names.filter((name) => !verifyMutantNames.some((known) => known === name)).map((name) => (name === '' ? 'an empty name' : name))
  if (unknown.length > 0) throw new UsageError(`--mutations takes ${listWords(verifyMutantNames, 'and')}, not ${listWords([...new Set(unknown)], 'and')}.`)
  return verifyMutantNames.filter((name) => names.includes(name))
}

type Shown = { baseline: RunResult | undefined; runFolder: string }

// The report for people and coding agents alike: the counts, then each survivor with its next step, each mutant with no
// verdict and why, each test whose baseline did not pass cleanly, and the tests left out.
function verifyText(result: VerifyResult, { baseline, runFolder }: Shown): string {
  const { survived, killed, notApplicable, error, tests, leftOut } = result.totals
  const counts = [`${survived} survived`, `${killed} killed`, ...(notApplicable === 0 ? [] : [`${notApplicable} not applicable`]), ...(error === 0 ? [] : [`${error} ${error === 1 ? 'error' : 'errors'}`])].join(', ')
  const lines = [`retest verify: ${counts} (${plural(tests, 'test')}) in ${formatDuration(result.durationMs)}, exit ${result.exitCode}`]
  for (const test of result.tests) {
    const place = `${formatLine(test.location)} ${testTitle(test.name, test.describePath)}`
    for (const mutant of test.mutants) if (mutant.outcome === 'survived') lines.push(`survived ${place}`, ...survivorLines(mutant))
    for (const mutant of test.mutants) if (mutant.outcome === 'error') lines.push(`error ${place}`, `  mutant: ${mutant.name} (${mutant.subject ?? ''})`, `  no verdict: ${mutant.message ?? ''}`, `  next: ${retestCommand} inspect ${runFolder}/mutants/${mutant.name}, then verify again`)
    if (test.baseline !== 'passed') lines.push(`${test.baseline} ${place}`, `  baseline: ${baselineWhy(test, baseline)}`, `  next: ${retestCommand} run ${formatLine(test.location)}, then verify again`)
  }
  if (leftOut > 0) lines.push(`left out ${plural(leftOut, 'test')} on phone, Mac or Electron targets: verify runs on browser targets only`)
  return `${lines.join('\n')}\n`
}

function survivorLines({ name, subject = '' }: VerifyMutant): string[] {
  if (name === 'network-fail') return [`  mutant: network-fail (${subject} -> 500)`, `  test still passed when ${subject} returned 500 (${survivedReason})`, '  next: check what the server kept, such as the record after a reload, or its answer on the page']
  return [`  mutant: skip-action (${subject})`, `  test still passed when ${subject} sent nothing (${survivedReason})`, '  next: check what this step changes, not what the page showed before it']
}

// The first line of why the baseline did not pass cleanly, from the run's own result.
function baselineWhy(test: VerifyTest, baseline: RunResult | undefined): string {
  const result = baseline?.files.flatMap((file) => file.tests).find((each) => mutationKey(each.testId, each.variant) === mutationKey(test.testId, test.variant))
  const why = result?.warning?.message ?? result?.failure?.message ?? `the test ${result?.status ?? 'did not run'}`
  return why.split('\n')[0] ?? why
}
