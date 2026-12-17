#!/usr/bin/env node
/**
 * Stand-in for the claude CLI as a router. Works only for `--model haiku`; any other model gets the
 * message the real CLI prints for a retired model, on stdout, and exit code 1. With
 * FAKE_CLAUDE_DOWN set every call fails for another reason. The model of each call is appended to
 * $FAKE_CLAUDE_LOG.
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${model}\n`);

process.stdin.resume();
process.stdin.on('end', () => {
  if (process.env.FAKE_CLAUDE_DOWN) {
    console.log('API Error: Connection error.');
    process.exit(1);
  }
  if (model !== 'haiku') {
    console.log(
      `There's an issue with the selected model (${model}). It may not exist or you may not have access to it. Run --model to pick a different model.`,
    );
    process.exit(1);
  }
  console.log(JSON.stringify({ action: 'final', answer: 'healed answer from haiku' }));
});
