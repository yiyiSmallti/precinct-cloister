import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const cli = promisify(execFile)
const text = { type: 'string' }
const textArray = { type: 'array', items: text }
const states = ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']
const object = (properties, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
})

export function reportTool(task, captureFile) {
  const { kind, repo } = task.project
  const properties = {
    file: { paths: textArray, note: text },
    code: { repo: text, branch: text, pr: { type: 'integer' } },
    answer: { text, sources: textArray },
  }[kind]
  const required = { file: ['paths'], code: ['repo', 'branch', 'pr'], answer: ['text'] }[kind]
  const schema = object({ state: { ...text, enum: states }, summary: text,
    deliverable: object({ kind: { ...text, enum: [kind] }, ...properties }, ['kind', ...required]) }, ['state', 'summary'])

  return {
    name: 'orchestrator_report',
    description: `Send a structured project report. A ready report requires the ${kind} deliverable. Other states carry only a summary.`,
    parameters: schema,
    async execute(report, execution) {
      execution.signal.throwIfAborted()
      if (execution.agent?.session.id !== task.session_id) throw new Error('Only the primary project Worker can report')
      if (!report.summary.trim()) throw new Error('A report needs a non-empty summary')
      const delivery = report.deliverable
      if (report.state === 'ready' ? !delivery : delivery !== undefined) throw new Error('Include a deliverable only when reporting ready')
      if (delivery?.kind === 'file' && (!delivery.paths.length || delivery.paths.some(path =>
        !path.trim() || path === '.' || /^(?:[/\\]|[a-z]:)/i.test(path) || path.split(/[/\\]/).includes('..')))) {
        throw new Error('List changed paths relative to the project workspace')
      }
      if (delivery?.kind === 'code') {
        const { stdout } = await cli('cloister-cli', ['branch'], { signal: execution.signal })
        const branch = stdout.trim()
        if (delivery.repo !== repo || delivery.branch !== branch || !Number.isSafeInteger(delivery.pr) || delivery.pr < 1)
          throw new Error(`Report a positive PR number on ${repo}:${branch}`)
      }
      if (delivery?.kind === 'answer' && (!delivery.text.trim() || delivery.sources?.some(source => !source.trim()))) {
        throw new Error('Provide the answer text and non-empty sources, if any')
      }
      if (report.state === 'ready' && delivery.kind === 'file') await captureFile(report, execution.signal)
      return report
    },
    output: {
      schema,
      render: () => [{ type: 'text', text: 'Project report accepted.' }],
      presentationMeta: (_args, report) => ({ cloisterProjectReport: report }),
    },
  }
}
