import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HIDDEN, createDockerFilter, policy, redactArgs, redactCommand, redactEnv, redactInspect, redactList } from '../src/dockerfilter.mjs';
import { loginExpiry, loginFindings } from '../src/login.mjs';

const linux = process.platform === 'linux';

test('environment: values hidden, harmless ones and names kept', () => {
  assert.equal(redactEnv('DB_PASSWORD=hunter2'), `DB_PASSWORD=${HIDDEN}`);
  assert.equal(redactEnv('TUNNEL_TOKEN=eyJh...'), `TUNNEL_TOKEN=${HIDDEN}`);
  assert.equal(redactEnv('SOMETHING=plain'), `SOMETHING=${HIDDEN}`, 'unknown names are hidden too');
  assert.equal(redactEnv('PUID=99'), 'PUID=99');
  assert.equal(redactEnv('pgid=100'), 'pgid=100');
  assert.equal(redactEnv('TZ=America/Chicago'), 'TZ=America/Chicago');
  assert.equal(redactEnv('WEBUI_PORT=8080'), 'WEBUI_PORT=8080');
  assert.equal(redactEnv('WEBUI_PORT=8080; curl x'), `WEBUI_PORT=${HIDDEN}`);
  assert.equal(redactEnv('EMPTY='), 'EMPTY=');
  assert.equal(redactEnv('NOEQUALS'), 'NOEQUALS');
});

test('arguments: values after secret flags, --flag=value and URL passwords hidden', () => {
  assert.deepEqual(redactArgs(['tunnel', '--no-autoupdate', 'run', '--token', 'eyJhIjoi']), ['tunnel', '--no-autoupdate', 'run', '--token', HIDDEN]);
  assert.deepEqual(redactArgs(['--api-key=abc', '--port=80']), [`--api-key=${HIDDEN}`, '--port=80']);
  assert.deepEqual(redactArgs(['--password', '--verbose']), ['--password', '--verbose'], 'a flag after a flag is not a value');
  assert.deepEqual(redactArgs(['postgres://user:pw@db/x']), [`postgres://user:${HIDDEN}@db/x`]);
  assert.equal(redactCommand('"cloudflared tunnel run --token eyJh"'), `"cloudflared tunnel run --token ${HIDDEN}"`);
  assert.equal(redactArgs(null), null);
});

test('inspect and list answers: secrets hidden, the rest untouched', () => {
  const c = redactInspect({
    Name: '/plex', Path: 'cloudflared', Args: ['--token', 'T'],
    Config: { Env: ['PLEX_CLAIM=claim-x', 'PUID=99'], Cmd: ['run', '--secret=s'], Entrypoint: ['/init'] },
    Mounts: [{ Type: 'bind', Source: '/mnt/user/appdata/plex', Destination: '/config', RW: true }],
    State: { Status: 'running', OOMKilled: false },
  });
  assert.deepEqual(c.Config.Env, [`PLEX_CLAIM=${HIDDEN}`, 'PUID=99']);
  assert.deepEqual(c.Config.Cmd, ['run', `--secret=${HIDDEN}`]);
  assert.deepEqual(c.Args, ['--token', HIDDEN]);
  assert.equal(c.Mounts[0].Source, '/mnt/user/appdata/plex');
  assert.equal(c.State.Status, 'running');
  const l = redactList([{ Names: ['/cf'], Command: 'cloudflared tunnel run --token abc' }]);
  assert.equal(l[0].Command, `cloudflared tunnel run --token ${HIDDEN}`);
});

test('policy: what is refused, checked or passed on', () => {
  assert.ok(policy('GET', '/v1.23/containers/x/json').refuse, 'old API versions');
  assert.ok(policy('POST', '/v1.19/containers/x/start').refuse);
  assert.ok(policy('POST', '/v0.9/containers/x/start').refuse);
  assert.ok(!policy('GET', '/v1.24/version').refuse);
  assert.ok(policy('POST', '/v1.45/containers/x/attach', { connection: 'Upgrade', upgrade: 'tcp' }).refuse);
  assert.equal(policy('GET', '/v1.45/containers/plex/json').redact, redactInspect);
  assert.equal(policy('GET', '/containers/plex/json').redact, redactInspect);
  assert.equal(policy('GET', '/v1.45/images/lscr.io/linuxserver/plex:latest/json').redact, redactInspect);
  assert.equal(policy('GET', '/v1.45/containers/json').redact, redactList);
  assert.ok(policy('POST', '/v1.45/containers/plex/start').noBody);
  assert.ok(policy('POST', '/v1.45/containers/plex/restart').noBody);
  assert.deepEqual(policy('GET', '/v1.45/containers/plex/logs'), {});
});

test('the filter end to end: inspect hidden, logs streamed, start settings refused', { skip: !linux && 'needs Linux (unix sockets)' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dfilter-'));
  const up = join(dir, 'proxy.sock');
  const mine = join(dir, 'claude.sock');
  const seen = [];
  const proxy = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${body}`);
      if (req.url.endsWith('/containers/plex/json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Name: '/plex', Config: { Env: ['PLEX_CLAIM=claim-x', 'TZ=UTC'] } }));
      } else if (req.url.includes('/logs')) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write('line 1\n');
        setTimeout(() => res.end('line 2\n'), 20);
      } else {
        res.writeHead(204);
        res.end();
      }
    });
  });
  await new Promise((r) => proxy.listen(up, r));
  const filter = createDockerFilter({ upstream: up, log: { error() {} } });
  await new Promise((r) => filter.listen(mine, r));
  const call = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const req = request({ socketPath: mine, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    req.on('error', reject);
    req.end(body);
  });
  try {
    const i = await call('GET', '/v1.45/containers/plex/json');
    assert.equal(i.status, 200);
    assert.deepEqual(JSON.parse(i.data).Config.Env, [`PLEX_CLAIM=${HIDDEN}`, 'TZ=UTC']);
    assert.ok(!i.data.includes('claim-x'));

    const l = await call('GET', '/v1.45/containers/plex/logs?stdout=1');
    assert.equal(l.data, 'line 1\nline 2\n');

    const bad = await call('POST', '/v1.45/containers/plex/start', JSON.stringify({ Binds: ['/:/host'], Privileged: true }), { 'content-type': 'application/json' });
    assert.equal(bad.status, 403);
    assert.ok(!seen.some((s) => s.includes('Privileged')), 'never reached the proxy');
    const ok = await call('POST', '/v1.45/containers/plex/start');
    assert.equal(ok.status, 204);

    const old = await call('POST', '/v1.19/containers/plex/start');
    assert.equal(old.status, 403);
  } finally {
    filter.close();
    proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('login: warned a week ahead, critical once expired, quiet otherwise', () => {
  const now = Date.UTC(2026, 11, 8, 12);
  const day = 86_400_000;
  assert.deepEqual(loginFindings(now + 20 * day, now), []);
  assert.deepEqual(loginFindings(null, now), []);
  const soon = loginFindings(now + 3 * day + 3600_000, now);
  assert.equal(soon.length, 1);
  assert.equal(soon[0].severity, 'warning');
  assert.equal(soon[0].key, 'login:claude:soon');
  assert.match(soon[0].title, /expires on 2026-12-11/);
  assert.match(soon[0].detail, /3 days left.*claude-login/);
  // The title is the same the next day: one problem, not a new one each day.
  assert.equal(loginFindings(now + 3 * day + 3600_000, now + day)[0].title, soon[0].title);
  const gone = loginFindings(now - day, now);
  assert.equal(gone[0].severity, 'critical');
  assert.equal(gone[0].key, 'login:claude:expired');
});

test('login expiry is read as Claude\'s user through claude-login, never by root', async () => {
  const calls = [];
  const asClaude = async (_cfg, args) => { calls.push(args); return { code: 0, stdout: '1765000000000\n', stderr: '' }; };
  assert.equal(await loginExpiry({}, asClaude, {}), 1765000000000);
  assert.deepEqual(calls[0], ['claude-login', '--expiry']);
  assert.equal(await loginExpiry({}, async () => ({ code: 0, stdout: '', stderr: '' }), {}), null);
  assert.equal(await loginExpiry({}, asClaude, { ANTHROPIC_API_KEY: 'k' }), null, 'an API key does not expire like this');
});
