'use strict'
const fs = require('node:fs')
const { createInterface } = require('node:readline')

const task = JSON.parse(fs.readFileSync(process.env.CLOISTER_TASK_FILE, 'utf8'))
const session = process.env.HOME + '/sessions/' + task.session_id + '.jsonl'
const previous = fs.existsSync(session) ? fs.readFileSync(session, 'utf8').trim().split('\n').length : 0
const emit = event => process.stdout.write(JSON.stringify(event) + '\n')
const ready = summary => emit({
  type: 'report', capture_ack: true, report_capture_id: 'worker_supplied_capture', run: 1000000,
  report: { state: 'ready', summary, deliverable: { kind: 'file', paths: ['notes.md'] } }
})
const note = text => fs.appendFileSync(session, JSON.stringify({ text }) + '\n')

async function main() {
  note(task.prompt)
  if (task.resumed && task.project.kind === 'code') {
    emit({ type: 'waiting', summary: 'code worker resumed with ' + previous + ' prior session lines' })
    for await (const _ of createInterface({ input: process.stdin })) {}
    return
  }
  if (task.resumed) {
    fs.writeFileSync('resume-check.txt', 'prior_session_lines=' + previous + '\n')
    fs.appendFileSync('notes.md', 'rebased worker\n')
    return
  }
  if (!task.prompt.includes('wait')) {
    fs.appendFileSync('notes.md', task.prompt + '\n')
    if (task.prompt === 'ready and exit') {
      emit({ type: 'report', report: { state: 'ready', summary: 'ready before exit',
        deliverable: { kind: 'file', paths: ['notes.md'] } } })
    }
    return
  }
  if (task.project.kind === 'file') {
    fs.writeFileSync('notes.md', 'first delivery\n')
    ready('first ready')
  } else {
    emit({ type: 'waiting', summary: 'waiting for a PR' })
  }
  let accepted = false
  for await (const line of createInterface({ input: process.stdin })) {
    const input = JSON.parse(line)
    if (input.type === 'report_captured') {
      if (!input.report_capture_id || !input.report_seq) throw Error('capture acknowledgement is incomplete')
      accepted = true
    } else if (input.type === 'message' && input.text === 'edit after ready') {
      if (!accepted) throw Error('follow-up reached the worker before capture acknowledgement')
      fs.writeFileSync('notes.md', 'second draft\n')
      emit({ type: 'progress', summary: 'workspace now has the second draft' })
    }
  }
}

main().then(() => process.exit(0), err => {
  emit({ type: 'blocked', summary: String(err) })
  process.exit(1)
})
