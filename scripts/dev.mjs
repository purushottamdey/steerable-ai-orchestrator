import { spawn } from 'node:child_process';

function run(label, args) {
  const child = spawn('npm', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (line) process.stdout.write(`[${label}] ${line}\n`);
    }
  });
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (line) process.stderr.write(`[${label}] ${line}\n`);
    }
  });
  child.on('exit', (code) => {
    if (code && code !== 0) {
      process.stderr.write(`[${label}] exited with code ${code}\n`);
    }
  });
  return child;
}

const daemon = run('daemon', ['run', 'dev', '--workspace=apps/daemon']);
const web = run('web', ['run', 'dev', '--workspace=apps/web']);

function shutdown() {
  daemon.kill('SIGTERM');
  web.kill('SIGTERM');
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
