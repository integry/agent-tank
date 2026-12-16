const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// POSIX executable and signal fixture. The TCP connection is loopback-only,
// so closing it proves the CLI exited even before an orphan is reaped.
const posix = process.platform === 'win32' ? it.skip : it;
posix.each(['shutdown', 'timeout'])('disposes of a running Grok CLI and private home on %s', async mode => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-stop-'));
  const server = net.createServer();
  const scratch = path.join(root, 'at-g-' + process.getuid());
  const auth = JSON.stringify({ 'cursor::session': { key: 'synthetic-session' } });
  let runner, socket;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await fs.writeFile(path.join(root, 'auth.json'), auth);
    await fs.symlink(process.execPath, path.join(root, 'node'));
    await fs.writeFile(path.join(root, 'grok'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
assert.equal(fs.readFileSync(path.join(process.env.HOME, '.grok/auth.json'), 'utf8'), ${JSON.stringify(auth)});
process.on('SIGTERM', () => {});
require('node:net').connect(${server.address().port}, '127.0.0.1');
setTimeout(() => process.exit(1), 6000);
`, { mode: 0o700 });
    const args = mode === 'shutdown'
      ? ['bin/agent-tank.js', '--agent', 'grok:work=' + root, '--once', '--json', '--no-history']
      : ['-e', `
        const { GrokAgent } = require('./src/agents/grok');
        const agent = new GrokAgent({ configPath: process.env.HOME });
        agent.getTimeout = () => 1000;
        agent.refresh().then(() => { if (!agent.error || agent.usage) process.exitCode = 1; });
      `];
    const connection = once(server, 'connection', { signal: AbortSignal.timeout(4000) });
    runner = spawn(process.execPath, args, {
      cwd: path.resolve(__dirname, '../..'), stdio: 'ignore',
      env: { HOME: root, TMPDIR: root, PATH: root },
    });
    const exited = once(runner, 'exit', { signal: AbortSignal.timeout(4500) });
    [socket] = await connection;
    const disconnected = once(socket, 'close', { signal: AbortSignal.timeout(2500) });
    const staged = () => fs.readdir(scratch).then(entries => entries.filter(item => item.startsWith('g-')));
    expect(await staged()).toHaveLength(1);
    if (mode === 'shutdown') runner.kill('SIGTERM');
    const [exit] = await Promise.all([exited, disconnected]);
    expect(exit).toEqual([0, null]);
    expect(await staged()).toEqual([]);
    expect(await fs.readFile(path.join(root, 'auth.json'), 'utf8')).toBe(auth);
  } finally {
    if (runner && runner.exitCode === null) runner.kill('SIGKILL');
    socket?.destroy();
    server.close();
    await fs.rm(root, { force: true, recursive: true });
  }
}, 10000);
