#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const runtime = fileURLToPath(new URL('./project-runtime.mjs', import.meta.url))
const child = spawn(process.execPath, [runtime], { stdio: ['pipe', 'inherit', 'inherit'] })
child.stdin.on('error', error => {
  if (error.code !== 'EPIPE') console.error('Project Worker stdin:', error.message)
})
process.stdin.pipe(child.stdin)

// Containerd signals the entry process. Give the DSH runtime EOF so it can cancel and checkpoint before exiting.
const stop = () => {
  process.stdin.unpipe(child.stdin)
  process.stdin.pause()
  child.stdin.end()
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
child.on('error', error => {
  console.error('Project Worker could not start:', error.message)
  stop()
  process.exitCode = 1
})
child.on('exit', code => {
  stop()
  process.exitCode = code ?? 1
})
