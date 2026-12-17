#!/usr/bin/env node
/**
 * Stand-in for npm. `test` fails when the folder holds FAIL_TESTS; `install -g` writes into
 * $FAKE_NPM_PREFIX instead of the real global prefix. Calls are appended to $FAKE_NPM_LOG as
 * "<cwd> <args>".
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const cwd = process.cwd();
if (process.env.FAKE_NPM_LOG) fs.appendFileSync(process.env.FAKE_NPM_LOG, `${cwd} ${args.join(' ')}\n`);

const [cmd] = args;
if (cmd === 'ci') {
  console.log('added 0 packages in 0s');
} else if (cmd === 'test') {
  if (fs.existsSync(path.join(cwd, 'FAIL_TESTS'))) {
    for (let i = 1; i <= 40; i++) console.log(`ok ${i} - passing case ${i}`);
    console.log('not ok 41 - the hub answers status');
    console.error('AssertionError: expected the status to load');
    process.exit(1);
  }
  console.log('# pass 1');
} else if (cmd === 'pack') {
  const dir = path.resolve(args[1]);
  const dest = args[args.indexOf('--pack-destination') + 1];
  const { name, version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name: string; version: string };
  const file = `${name}-${version}.tgz`;
  fs.writeFileSync(path.join(dest, file), `packed:${dir}`);
  console.log(file);
} else if (cmd === 'install' && args.includes('-g')) {
  const tgz = args[args.length - 1];
  const prefix = process.env.FAKE_NPM_PREFIX;
  if (!prefix) {
    console.error('FAKE_NPM_PREFIX is not set');
    process.exit(1);
  }
  fs.mkdirSync(prefix, { recursive: true });
  fs.writeFileSync(path.join(prefix, 'installed.txt'), fs.readFileSync(tgz, 'utf8'));
} else {
  console.error(`fake npm does not support: ${args.join(' ')}`);
  process.exit(2);
}
