import { lstatSync, readFileSync } from 'node:fs';

try {
  const file = process.argv[2];
  const st = lstatSync(file);
  if (st.isFile() && st.uid === process.getuid() && (st.mode & 0o077) === 0 &&
      st.size === 9 && readFileSync(file,'ascii') === 'approved\n') process.exit(0);
} catch {
  // Missing or unreadable approvals block tool execution. Do not read hook inputs.
}
console.log(JSON.stringify({hookSpecificOutput:{
  hookEventName:'PreToolUse', permissionDecision:'deny',
  permissionDecisionReason:'等待本人在连廊确认本次派单。'
}}));
