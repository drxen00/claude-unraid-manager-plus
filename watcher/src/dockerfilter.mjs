// Claude's Docker socket: a small filter in front of the socket proxy.
//
// `docker inspect` returns each container's environment, and `docker ps`
// its full command line; both often hold passwords, API keys and tunnel
// tokens. The socket proxy (another container) can allow or refuse a request
// but cannot change an answer. So Claude's user talks to this filter instead
// (CLAUDE_DOCKER_HOST), which:
//   - hides environment values (except a few harmless ones like PUID, TZ)
//     and secret-looking command-line arguments in container and image
//     inspect and in the container list;
//   - refuses API versions below 1.24 (where `start` could carry a
//     HostConfig: binds, privileged), any connection upgrade (attach, exec
//     streams), and a body on start / stop / restart / kill;
//   - passes everything else on to the proxy, whose allowlist still decides.
//
// It only holds if Claude's user cannot reach the proxy socket itself: the
// proxy serves it 0600 (root only) and the entrypoint warns otherwise.
import { createServer, request } from 'node:http';

/** Environment variables whose values are shown as they are. */
export const SAFE_ENV = new Set([
  'PUID', 'PGID', 'UID', 'GID', 'UMASK', 'UMASK_SET', 'TZ', 'PATH', 'HOME', 'LANG', 'LANGUAGE', 'LC_ALL', 'TERM',
  'HOST_OS', 'HOST_HOSTNAME', 'HOST_CONTAINERNAME', 'NVIDIA_VISIBLE_DEVICES', 'NVIDIA_DRIVER_CAPABILITIES',
  'S6_VERBOSITY', 'S6_BEHAVIOUR_IF_STAGE2_FAILS', 'VERSION', 'DEBUG', 'LOG_LEVEL',
]);
export const HIDDEN = '<hidden>';
const SECRETISH = /pass|secret|token|key|auth|cred|cookie|session|private|salt|cert|dsn|webhook/i;

/** "NAME=value" → value hidden unless harmless (a known name, or a port number). */
export function redactEnv(entry) {
  const s = String(entry);
  const eq = s.indexOf('=');
  if (eq < 0) return s;
  const name = s.slice(0, eq);
  const value = s.slice(eq + 1);
  if (value === '' || SAFE_ENV.has(name.toUpperCase())) return s;
  if (/(^|_)PORT$/i.test(name) && /^\d{1,5}$/.test(value)) return s;
  return `${name}=${HIDDEN}`;
}

/** Command-line arguments: the value after a secret-looking flag, or in --flag=value, hidden. */
export function redactArgs(args) {
  if (!Array.isArray(args)) return args;
  const out = [];
  let hideNext = false;
  for (const a of args) {
    const s = String(a);
    if (hideNext && !s.startsWith('-')) { out.push(HIDDEN); hideNext = false; continue; }
    hideNext = false;
    const m = /^(--?[^=\s]+)=(.*)$/s.exec(s);
    if (m && SECRETISH.test(m[1])) { out.push(`${m[1]}=${HIDDEN}`); continue; }
    if (/^--?\S+$/.test(s) && SECRETISH.test(s)) hideNext = true;
    // A bare credential in a URL: scheme://user:pass@host
    out.push(s.replace(/(\w+:\/\/[^/\s:@]+:)[^@\s]+@/g, `$1${HIDDEN}@`));
  }
  return out;
}

/** `docker ps`' Command: one string, split on spaces for redactArgs. */
export function redactCommand(cmd) {
  if (typeof cmd !== 'string') return cmd;
  const quoted = /^".*"$/s.test(cmd);
  const inner = quoted ? cmd.slice(1, -1) : cmd;
  const out = redactArgs(inner.split(' ')).join(' ');
  return quoted ? `"${out}"` : out;
}

function redactConfig(c) {
  if (!c || typeof c !== 'object') return;
  if (Array.isArray(c.Env)) c.Env = c.Env.map(redactEnv);
  if (Array.isArray(c.Cmd)) c.Cmd = redactArgs(c.Cmd);
  if (Array.isArray(c.Entrypoint)) c.Entrypoint = redactArgs(c.Entrypoint);
}

/** A container or image inspect answer, secrets hidden (in place; also returned). */
export function redactInspect(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  redactConfig(obj.Config);
  redactConfig(obj.ContainerConfig);
  if (Array.isArray(obj.Args)) obj.Args = redactArgs(obj.Args);
  if (typeof obj.Path === 'string') obj.Path = redactArgs([obj.Path])[0];
  return obj;
}

/** The container list (`docker ps`): each Command line, secrets hidden. */
export function redactList(list) {
  if (!Array.isArray(list)) return list;
  for (const c of list) if (c && typeof c === 'object') c.Command = redactCommand(c.Command);
  return list;
}

/**
 * What to do with a request: { refuse: 'why' } | { redact: fn } | {}.
 * `path` is the URL path without the query.
 */
export function policy(method, path, headers = {}) {
  const conn = String(headers.connection ?? '').toLowerCase();
  if (headers.upgrade || conn.includes('upgrade')) return { refuse: 'connection upgrades (attach, exec) are not allowed' };
  const v = /^\/v(\d+)\.(\d+)(\/.*)$/.exec(path);
  if (v && (Number(v[1]) < 1 || (Number(v[1]) === 1 && Number(v[2]) < 24))) return { refuse: 'Docker API versions below 1.24 are not allowed' };
  const p = v ? v[3] : path;
  if (method === 'GET' && /^\/containers\/[^/]+\/json$/.test(p)) return { redact: redactInspect };
  if (method === 'GET' && /^\/images\/.+\/json$/.test(p)) return { redact: redactInspect };
  if (method === 'GET' && p === '/containers/json') return { redact: redactList };
  if (method === 'POST' && /^\/containers\/[^/]+\/(start|stop|restart|kill)$/.test(p)) return { noBody: true };
  return {};
}

const MAX_BUFFER = 16 * 1024 * 1024;

function refuse(res, status, message) {
  const body = JSON.stringify({ message: `claude-docker-filter: ${message}` });
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/** The filter server: `upstream` is the proxy's socket path. Call .listen(path). */
export function createDockerFilter({ upstream, log = console }) {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const rule = policy(req.method, path, req.headers);
    if (rule.refuse) return refuse(res, 403, rule.refuse);

    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 65_536) chunks.push(c); });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (size > 65_536) return refuse(res, 413, 'request body too large');
      if (rule.noBody && body.length && !/^\s*(\{\s*\}|null)?\s*$/.test(body.toString())) {
        return refuse(res, 403, 'start, stop, restart and kill take no settings');
      }
      const headers = { ...req.headers, host: 'docker' };
      delete headers['transfer-encoding'];
      headers['content-length'] = String(body.length);
      const up = request({ socketPath: upstream, method: req.method, path: req.url, headers }, (ur) => {
        if (!rule.redact || ur.statusCode !== 200) {
          res.writeHead(ur.statusCode ?? 502, ur.headers);
          ur.pipe(res);
          return;
        }
        const parts = [];
        let n = 0;
        ur.on('data', (c) => { n += c.length; if (n <= MAX_BUFFER) parts.push(c); });
        ur.on('end', () => {
          if (n > MAX_BUFFER) return refuse(res, 502, 'answer too large to check');
          let out;
          try {
            out = Buffer.from(JSON.stringify(rule.redact(JSON.parse(Buffer.concat(parts).toString('utf8')))));
          } catch {
            return refuse(res, 502, 'answer could not be checked');
          }
          const h = { ...ur.headers, 'content-length': String(out.length) };
          delete h['transfer-encoding'];
          res.writeHead(200, h);
          res.end(out);
        });
        ur.on('error', () => res.destroy());
      });
      up.on('error', (err) => {
        log.error?.(`claude-docker-filter: proxy unreachable: ${err.message}`);
        if (!res.headersSent) refuse(res, 502, 'the Docker proxy is not reachable');
        else res.destroy();
      });
      res.on('close', () => up.destroy());
      up.end(body);
    });
  });
  // Docker clients may try to upgrade (attach); never hand over a raw stream.
  server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'));
  return server;
}
