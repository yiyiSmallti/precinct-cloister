export default function activate(pi) {
  pi.on('before_agent_start', () => {
    process.stderr.write('ISOLATED_QA_UNEXPECTED_TURN\n');
    throw Error('An invitation must not start a turn');
  });
}
