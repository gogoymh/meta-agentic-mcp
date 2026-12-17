#!/usr/bin/env node
/**
 * Stand-in for git over folders made by createFakeRepo: .fakegit.json holds the branches and the
 * commits in order. Supports only what the hub runs. Calls are appended to $FAKE_GIT_LOG.
 */
import fs from 'node:fs';
import path from 'node:path';

interface State {
  head: string;
  branches: Record<string, string>;
  commits: string[];
  origin?: string;
}

const args = process.argv.slice(2);
if (process.env.FAKE_GIT_LOG) fs.appendFileSync(process.env.FAKE_GIT_LOG, args.join(' ') + '\n');
const delay = Number(process.env.FAKE_GIT_DELAY_MS ?? 0);

let dir = process.cwd();
if (args[0] === '-C') {
  dir = args[1];
  args.splice(0, 2);
}
const plain = args.filter((a) => !a.startsWith('--') || a.includes('..'));
const fail = (message: string, code = 128): never => {
  process.stderr.write(`fatal: ${message}\n`);
  process.exit(code);
};
const load = (where: string): State => {
  try {
    return JSON.parse(fs.readFileSync(path.join(where, '.fakegit.json'), 'utf8')) as State;
  } catch {
    return fail(`not a git repository: ${where}`);
  }
};

function main(): void {
  const [cmd] = plain;
  if (cmd === 'rev-parse' && args.includes('--abbrev-ref')) {
    console.log(load(dir).head);
    return;
  }
  if (cmd === 'rev-parse') {
    const ref = plain[1].replace(/^refs\/heads\//, '').replace(/\^\{commit\}$/, '');
    const found = load(dir).branches[ref];
    if (!found) fail(`Needed a single revision`, 1);
    console.log(found);
    return;
  }
  if (cmd === 'rev-list') {
    const [from, to] = plain[1].split('..');
    const { commits } = load(dir);
    const a = commits.indexOf(from);
    const b = commits.indexOf(to);
    if (a === -1 || b === -1) fail(`bad revision '${plain[1]}'`);
    console.log(Math.max(0, b - a));
    return;
  }
  if (cmd === 'clone') {
    const [, src, dst] = plain;
    const state = load(src);
    fs.mkdirSync(dst, { recursive: true });
    fs.writeFileSync(path.join(dst, '.fakegit.json'), JSON.stringify({ ...state, origin: path.resolve(src) }));
    return;
  }
  if (cmd === 'checkout') {
    const state = load(dir);
    const target = plain[1];
    if (!state.origin || !state.commits.includes(target)) fail(`reference is not a tree: ${target}`, 1);
    fs.cpSync(state.origin!, dir, { recursive: true, filter: (p) => path.basename(p) !== '.fakegit.json' });
    return;
  }
  fail(`fake git does not support: ${args.join(' ')}`, 2);
}

if (delay > 0) setTimeout(main, delay);
else main();
