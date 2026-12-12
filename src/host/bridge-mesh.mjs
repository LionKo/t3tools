import { execFile } from 'node:child_process';
import { createConnection, isIP } from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isValidEnvironmentId } from './remote-bridge-protocol.mjs';

export function isMeshIp(ip) {
  return (isIP(ip) === 4 && /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) ||
    (isIP(ip) === 6 && /^fd7a:115c:a1e0:/i.test(ip));
}

export function nodeName(value) {
  return String(value || '').trim().toLowerCase().split('.')[0].replace(/^prismdesk-/, '').slice(0, 63);
}

function prismStatus() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    const socket = createConnection('\\\\.\\pipe\\PrismDeskNetIPC');
    const timer = setTimeout(() => finish(null), 2200);
    let data = '';
    function finish(value) {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    }
    socket.once('connect', () => socket.write('{"method":"get_status","params":{}}\n'));
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) return finish(null);
      if (!data.includes('\n')) return;
      try {
        const msg = JSON.parse(data.split('\n')[0]);
        finish(msg.ok ? msg.data : null);
      } catch { finish(null); }
    });
    socket.once('error', () => finish(null));
    socket.once('close', () => finish(null));
  });
}

function tailscaleStatus() {
  return new Promise((resolve) => {
    execFile('tailscale', ['status', '--json'], { windowsHide: true, timeout: 2500, maxBuffer: 4194304 },
      (err, stdout) => {
        try { resolve(err ? null : JSON.parse(stdout)); } catch { resolve(null); }
      });
  });
}

export function mergeDirectory(ts, prism) {
  const peersByIp = new Map(), nodes = [], local = [];
  function add(provider, self, name, ips, online) {
    const ip = ips?.find(ip => isMeshIp(ip) && isIP(ip) === 4) || ips?.find(isMeshIp);
    if (!ip || !name) return;
    peersByIp.set(ip, name);
    if (self || online) (self ? local : nodes).push({ provider, name, ip });
  }
  if (ts?.BackendState === 'Running') {
    for (const n of [ts.Self, ...Object.values(ts.Peer || {})]) {
      if (n) add('Tailscale', n === ts.Self, n.HostName || n.DNSName?.split('.')[0], n.TailscaleIPs, n.Online);
    }
  }
  if (prism?.tun_active && prism.logged_in && prism.backend_state === 'Running') {
    for (const n of [prism.self_node, ...(prism.peers || [])]) {
      if (n) add('PrismDesk', n === prism.self_node, n.hostname, [n.tailscale_ip], n.online);
    }
  }
  return { selfName: local[0]?.name || '', peersByIp, nodes, local };
}

export async function discoverMesh() {
  return mergeDirectory(...await Promise.all([tailscaleStatus().catch(() => null), prismStatus().catch(() => null)]));
}

export function routesFor(peer, directory, previous) {
  const origin = new URL(peer.url);
  const name = nodeName(peer.autoHost);
  if (!name || origin.protocol !== 'http:' || !isMeshIp(origin.hostname.replace(/^\[|\]$/g, ''))) return [];
  const found = new Map();
  for (const n of directory.nodes || []) {
    if (!isMeshIp(n.ip) || nodeName(n.name) !== name) continue;
    const host = isIP(n.ip) === 6 ? '[' + n.ip + ']' : n.ip;
    const url = 'http://' + host + (origin.port ? ':' + origin.port : '');
    found.set(url, { url, provider: n.provider });
  }
  return [...found.values()].sort((a, b) => Number(b.url === previous) - Number(a.url === previous));
}

// Each request is a fresh mutual challenge. Only the two MACs go over the wire.
// Bind the return proof to the exact response (including 304 and compressed bodies).
function mac(key, ...parts) {
  return createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
}
function equal(a, b) {
  return typeof b === 'string' && /^[0-9a-f]{64}$/.test(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
function proof(token, from, to, nonce, path, etag) {
  const session = mac(token, 't3bridge-v2', from, to, nonce);
  const signature = mac(session, 'GET', path, etag);
  return {
    headers: { 'x-bridge-from': from, 'x-bridge-nonce': nonce, 'x-bridge-mac': signature },
    matches: value => equal(signature, value),
    response(status, tag, body) {
      return createHmac('sha256', session).update(JSON.stringify(['response', signature, status, tag])).update(body).digest('hex');
    },
    verify(status, tag, body, value) { return equal(this.response(status, tag, body), value); }
  };
}
export function challenge(token, from, to, path, etag) {
  if (!isValidEnvironmentId(from) || !isValidEnvironmentId(to)) throw new Error('identityMismatch');
  return proof(token, from, to, Date.now() + '-' + randomBytes(24).toString('hex'), path, etag);
}
export function authenticate(req, token, local, seen) {
  const from = req.headers['x-bridge-from'], nonce = req.headers['x-bridge-nonce'];
  if (req.method !== 'GET' || !isValidEnvironmentId(from) || !isValidEnvironmentId(local) ||
      !/^\d{13}-[a-f0-9]{48}$/.test(nonce || '')) return null;
  const now = Date.now(), time = Number(nonce.slice(0, 13));
  if (Math.abs(now - time) > 120000 || seen.has(nonce)) return null;
  const p = proof(token, from, local, nonce, req.url, req.headers['if-none-match'] || '');
  if (!p.matches(req.headers['x-bridge-mac'])) return null;
  for (const [key, expiry] of seen) if (expiry < now) seen.delete(key);
  if (seen.size >= 12000) return null;
  seen.set(nonce, time + 120000);
  return p;
}
