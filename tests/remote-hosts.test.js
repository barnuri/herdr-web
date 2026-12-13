'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const { HerdrWebServer } = require('../server');
const { HostRegistry } = require('../lib/hosts');
const { isAllowedAddress, createGuardedLookup } = require('../lib/host-policy');
const { isAuthorized } = require('../lib/auth');
const { probeHost } = require('../lib/remote-proxy');

const SECRET = 'sekret-token-123';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function request(port, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('close', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const json = (value) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });

describe('target policy', () => {
  test('allows loopback, RFC1918, Tailscale CGNAT and the Tailscale ULA', () => {
    for (const ok of ['127.0.0.1', '127.9.9.9', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.5', '100.64.0.1', '100.124.199.113', '100.127.255.255', '::1', 'fd7a:115c:a1e0::1', 'fd7a:115c:a1e0:ab12::5', '::ffff:10.0.0.1', '::ffff:7f00:1']) {
      assert.equal(isAllowedAddress(ok), true, ok);
    }
  });

  test('denies public, link-local, adjacent and other ranges', () => {
    for (const bad of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '172.15.255.255', '100.63.255.255', '100.128.0.1', '169.254.169.254', '0.0.0.0', '192.169.0.1', '11.0.0.1', '::', 'fe80::1', 'fc00::1', 'fd7a:115c:a1e1::1', '2001:4860:4860::8888', '::ffff:8.8.8.8', 'not-an-ip', '']) {
      assert.equal(isAllowedAddress(bad), false, bad);
    }
  });

  test('guarded lookup refuses a name that resolves outside the ranges, even if one address is fine', async () => {
    const lookup = createGuardedLookup((host, opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }, { address: '8.8.8.8', family: 4 }]));
    await assert.rejects(() => new Promise((resolve, reject) => lookup('x.example', {}, (e, a) => (e ? reject(e) : resolve(a)))), /outside the allowed ranges/);
  });

  test('guarded lookup answers both the single and the all form for an allowed name', async () => {
    const lookup = createGuardedLookup((host, opts, cb) => cb(null, [{ address: '100.64.0.9', family: 4 }]));
    const single = await new Promise((resolve) => lookup('pc.ts.net', {}, (e, a, f) => resolve([a, f])));
    assert.deepEqual(single, ['100.64.0.9', 4]);
    const all = await new Promise((resolve) => lookup('pc.ts.net', { all: true }, (e, list) => resolve(list)));
    assert.deepEqual(all, [{ address: '100.64.0.9', family: 4 }]);
  });
});

describe('HostRegistry', () => {
  let dir;
  let registry;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-hosts-'));
    registry = new HostRegistry(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('adds a host, slugs the id, and stores the token separately without returning it', () => {
    const host = registry.add({ name: 'My PC', url: 'http://100.124.199.113:7936/', token: SECRET });
    assert.equal(host.id, 'my-pc');
    assert.equal(host.url, 'http://100.124.199.113:7936');
    assert.equal(host.has_token, true);
    assert.equal(JSON.stringify(registry.list()).includes(SECRET), false);
    assert.equal(fs.readFileSync(path.join(dir, 'hosts.json'), 'utf8').includes(SECRET), false);
    assert.equal(fs.readFileSync(path.join(dir, 'hosts', 'my-pc.token'), 'utf8').trim(), SECRET);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dir, 'hosts', 'my-pc.token')).mode & 0o777, 0o600);
    }
    assert.equal(registry.get('my-pc').token, SECRET);
  });

  test('keeps ids unique and removes the token file with the host', () => {
    registry.add({ name: 'pc', url: 'http://10.0.0.1:1', token: SECRET });
    assert.equal(registry.add({ name: 'pc', url: 'http://10.0.0.2:1' }).id, 'pc-2');
    assert.equal(registry.remove('pc'), true);
    assert.equal(fs.existsSync(path.join(dir, 'hosts', 'pc.token')), false);
    assert.equal(registry.remove('pc'), false);
  });

  test('rejects bad urls, credentials in the url, public IPs and bad names', () => {
    assert.throws(() => registry.add({ name: 'a', url: 'ftp://10.0.0.1' }), /http/);
    assert.throws(() => registry.add({ name: 'a', url: 'http://u:p@10.0.0.1' }), /token field/);
    assert.throws(() => registry.add({ name: 'a', url: 'http://8.8.8.8' }), /allowed ranges/);
    assert.throws(() => registry.add({ name: '', url: 'http://10.0.0.1' }), /name/);
    assert.throws(() => registry.add({ name: 'a', url: 'http://10.0.0.1', token: 'a\nb' }), /token/);
  });
});

describe('remote hosts over HTTP', () => {
  let dir;
  let registry;
  let upstream;
  let upstreamPort;
  let upstreamSeen;
  let server;
  let front;
  let frontPort;
  let upstreamWss;
  const sockets = [];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-hosts-'));
    registry = new HostRegistry(dir);
    upstreamSeen = [];
    upstream = http.createServer((req, res) => {
      upstreamSeen.push({ method: req.method, url: req.url, headers: req.headers });
      req.url = req.url.split('?')[0];
      if (req.url === '/meta') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ clientBidi: false }));
      } else if (req.url === '/tui/api/envs') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'a=b' });
        res.end('[{"id":"default"}]');
      } else if (req.url === '/redir') {
        res.writeHead(302, { Location: 'http://8.8.8.8/' });
        res.end();
      } else if (req.url === '/big') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.alloc(9 * 1024 * 1024));
      } else if (req.url === '/big-cl') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 9 * 1024 * 1024 });
        res.end(Buffer.alloc(9 * 1024 * 1024));
      } else if (req.url === '/sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: one\n\n');
        setTimeout(() => res.end('data: two\n\n'), 50);
      } else if (req.url === '/echo' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => res.end(Buffer.concat(chunks)));
      } else if (req.url === '/needs-token') {
        res.writeHead(401);
        res.end('no');
      } else {
        res.writeHead(404);
        res.end('nope');
      }
    });
    upstreamWss = new WebSocket.Server({ server: upstream });
    upstreamWss.on('connection', (socket, req) => {
      upstreamSeen.push({ method: 'WS', url: req.url, headers: req.headers });
      socket.on('message', (data) => socket.send(`echo:${data}`));
    });
    upstreamPort = await listen(upstream);

    server = new HerdrWebServer({ host: '127.0.0.1', port: 0, topologyPollMs: 2000, allowedOrigins: [], authToken: null }, { publicKey: 'k' }, undefined, registry);
    front = http.createServer((req, res) => server.handleHttp(req, res));
    server.startListener(front, 0, 'http');
    await new Promise((resolve) => (front.listening ? resolve() : front.once('listening', resolve)));
    frontPort = front.address().port;
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) { socket.terminate(); }
    upstreamWss.close();
    front.closeAllConnections();
    upstream.closeAllConnections();
    await new Promise((resolve) => front.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const addHost = (token = SECRET) => registry.add({ name: 'pc', url: `http://127.0.0.1:${upstreamPort}`, token });

  describe('API', () => {
    test('POST, GET, test and DELETE never return the token', async () => {
      const created = await request(frontPort, 'POST', '/api/hosts', json({ name: 'pc', url: `http://127.0.0.1:${upstreamPort}`, token: SECRET }));
      assert.equal(created.status, 201);
      const listed = await request(frontPort, 'GET', '/api/hosts');
      assert.deepEqual(JSON.parse(listed.text).map((h) => h.id), ['pc']);
      const tested = await request(frontPort, 'POST', '/api/hosts/pc/test');
      assert.equal(JSON.parse(tested.text).state, 'online');
      const removed = await request(frontPort, 'DELETE', '/api/hosts/pc');
      assert.equal(removed.status, 200);
      for (const response of [created, listed, tested, removed]) {
        assert.equal(response.text.includes(SECRET), false);
      }
      assert.equal((await request(frontPort, 'DELETE', '/api/hosts/pc')).status, 404);
    });

    test('test for an unsaved host reports online, unauthorized and unreachable states', async () => {
      const body = (url, token) => json({ url, token });
      const ok = await request(frontPort, 'POST', '/api/hosts/test', body(`http://127.0.0.1:${upstreamPort}`));
      assert.equal(JSON.parse(ok.text).state, 'online');
      const closed = await request(frontPort, 'POST', '/api/hosts/test', body('http://127.0.0.1:1'));
      assert.equal(JSON.parse(closed.text).state, 'unreachable');
      const denied = await request(frontPort, 'POST', '/api/hosts/test', body('http://8.8.8.8'));
      assert.equal(denied.status, 400);
    });

    test('a foreign browser Origin cannot add, test or remove hosts', async () => {
      const headers = { ...json({}).headers, origin: 'http://evil.example.com' };
      for (const [method, url] of [['POST', '/api/hosts'], ['POST', '/api/hosts/test'], ['DELETE', '/api/hosts/pc']]) {
        assert.equal((await request(frontPort, method, url, { headers, body: '{}' })).status, 403, url);
      }
      assert.deepEqual(registry.list(), []);
    });

    test('rejects a public address', async () => {
      const response = await request(frontPort, 'POST', '/api/hosts', json({ name: 'x', url: 'http://8.8.8.8:7936' }));
      assert.equal(response.status, 400);
    });
  });

  describe('HTTP proxy', () => {
    test('forwards, adds the Bearer token, strips cookies and authorization, and drops set-cookie', async () => {
      addHost();
      const response = await request(frontPort, 'GET', '/remote/pc/tui/api/envs?x=1', { headers: { cookie: 'session=abc', authorization: 'Bearer browser', referer: 'http://front' } });
      assert.equal(response.status, 200);
      assert.equal(response.text, '[{"id":"default"}]');
      assert.equal(response.headers['set-cookie'], undefined);
      const seen = upstreamSeen.at(-1);
      assert.equal(seen.headers.authorization, `Bearer ${SECRET}`);
      assert.equal(seen.headers.cookie, undefined);
      assert.equal(seen.headers.referer, undefined);
      assert.equal(seen.url, '/tui/api/envs?x=1');
    });

    test('keeps the query string and forwards a POST body', async () => {
      addHost(null);
      const response = await request(frontPort, 'POST', '/remote/pc/echo', { body: 'hello' });
      assert.equal(response.text, 'hello');
      assert.equal(upstreamSeen.at(-1).headers.authorization, undefined);
    });

    test('streams SSE without buffering', async () => {
      addHost();
      const chunks = [];
      await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: frontPort, path: '/remote/pc/sse' }, (res) => {
          assert.equal(res.headers['content-type'], 'text/event-stream');
          res.on('data', (c) => chunks.push(c.toString()));
          res.on('end', resolve);
        }).on('error', reject);
      });
      assert.equal(chunks.join(''), 'data: one\n\ndata: two\n\n');
    });

    test('refuses a redirect from the host', async () => {
      addHost();
      const response = await request(frontPort, 'GET', '/remote/pc/redir');
      assert.equal(response.status, 502);
      assert.equal(response.headers.location, undefined);
      assert.match(response.text, /redirect/);
    });

    test('caps a non-stream response: declared length is refused, undeclared length is cut off', async () => {
      addHost();
      const declared = await request(frontPort, 'GET', '/remote/pc/big-cl');
      assert.equal(declared.status, 502);
      assert.match(declared.text, /too large/);
      const chunked = await request(frontPort, 'GET', '/remote/pc/big');
      assert.ok(chunked.text.length < 9 * 1024 * 1024);
    });

    test('a host that needs a token gives a clear message and the token never appears', async () => {
      addHost();
      const response = await request(frontPort, 'GET', '/remote/pc/needs-token');
      assert.equal(response.status, 401);
      assert.equal(response.text.includes(SECRET), false);
      assert.match(response.text, /rejected the token/);
    });

    test('an unknown host is 404 and an unreachable one is 502, not a hang', async () => {
      assert.equal((await request(frontPort, 'GET', '/remote/nope/meta')).status, 404);
      registry.add({ name: 'dead', url: 'http://127.0.0.1:1' });
      const dead = await request(frontPort, 'GET', '/remote/dead/meta');
      assert.equal(dead.status, 502);
      assert.match(dead.text, /unreachable/);
    });

    test('a foreign browser Origin cannot use the proxy', async () => {
      addHost();
      const response = await request(frontPort, 'GET', '/remote/pc/meta', { headers: { origin: 'http://evil.example.com' } });
      assert.equal(response.status, 403);
      assert.equal(upstreamSeen.length, 0);
    });

    test('a hostname that rebinds to a public address is refused at connect time', async () => {
      let answers = 0;
      server.hostLookup = createGuardedLookup((host, opts, cb) => {
        answers += 1;
        cb(null, [{ address: answers === 1 ? '127.0.0.1' : '8.8.8.8', family: 4 }]);
      });
      registry.add({ name: 'rebind', url: `http://rebind.test:${upstreamPort}` });
      const first = await request(frontPort, 'GET', '/remote/rebind/meta');
      assert.equal(first.status, 200);
      const second = await request(frontPort, 'GET', '/remote/rebind/meta');
      assert.equal(second.status, 403);
      assert.match(second.text, /outside the allowed ranges/);
      assert.equal(upstreamSeen.length, 1);
    });

    test('probeHost denies a name that resolves to a public address without connecting', async () => {
      const lookup = createGuardedLookup((host, opts, cb) => cb(null, [{ address: '8.8.8.8', family: 4 }]));
      const result = await probeHost({ url: 'http://example.ts.net:7936' }, { lookup });
      assert.equal(result.state, 'denied');
    });
  });

  describe('WebSocket proxy', () => {
    test('relays the terminal socket with the host token and the upstream origin', async () => {
      addHost();
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/remote/pc/tui/ws?device=desktop`, { origin: `http://127.0.0.1:${frontPort}`, headers: { cookie: 'x=1' } });
      sockets.push(ws);
      const reply = await new Promise((resolve, reject) => {
        ws.on('open', () => ws.send('ping'));
        ws.on('message', (data) => resolve(String(data)));
        ws.on('error', reject);
      });
      assert.equal(reply, 'echo:ping');
      const seen = upstreamSeen.find((entry) => entry.method === 'WS');
      assert.equal(seen.url, '/tui/ws?device=desktop');
      assert.equal(seen.headers.authorization, `Bearer ${SECRET}`);
      assert.equal(seen.headers.cookie, undefined);
      assert.equal(seen.headers.origin, `http://127.0.0.1:${upstreamPort}`);
    });

    test('refuses a foreign Origin and an unknown host', async () => {
      addHost();
      const attempt = (target, origin) => new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${frontPort}${target}`, { origin });
        sockets.push(ws);
        ws.on('unexpected-response', (req, res) => resolve(res.statusCode));
        ws.on('error', () => {});
      });
      assert.equal(await attempt('/remote/pc/tui/ws', 'http://evil.example.com'), 403);
      assert.equal(await attempt('/remote/nope/tui/ws', `http://127.0.0.1:${frontPort}`), 404);
    });

    test('local sockets still work beside the proxy (unknown path is 404)', async () => {
      const status = await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/nothing`);
        sockets.push(ws);
        ws.on('unexpected-response', (req, res) => resolve(res.statusCode));
        ws.on('error', () => {});
      });
      assert.equal(status, 404);
    });
  });
});

describe('authToken', () => {
  test('is off by default and needs a matching Bearer when set', () => {
    assert.equal(isAuthorized(null, { headers: {} }), true);
    assert.equal(isAuthorized('s3', { headers: {} }), false);
    assert.equal(isAuthorized('s3', { headers: { authorization: 'Bearer nope' } }), false);
    assert.equal(isAuthorized('s3', { headers: { authorization: 's3' } }), false);
    assert.equal(isAuthorized('s3', { headers: { authorization: 'Bearer s3' } }), true);
  });

  test('the server answers 401 without it and serves with it', async () => {
    const server = new HerdrWebServer({ host: '127.0.0.1', port: 0, topologyPollMs: 2000, allowedOrigins: [], authToken: 's3' }, { publicKey: 'k' });
    const front = http.createServer((req, res) => server.handleHttp(req, res));
    const port = await listen(front);
    assert.equal((await request(port, 'GET', '/meta')).status, 401);
    assert.equal((await request(port, 'GET', '/meta', { headers: { authorization: 'Bearer s3' } })).status, 200);
    await new Promise((resolve) => front.close(resolve));
  });

  test('config accepts a string token and ignores a non-string one', () => {
    const { loadConfig } = require('../lib/config');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-cfg-'));
    const previous = process.env.HERDR_PLUGIN_CONFIG_DIR;
    process.env.HERDR_PLUGIN_CONFIG_DIR = dir;
    try {
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ authToken: 'abc' }));
      assert.equal(loadConfig().authToken, 'abc');
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ authToken: 5 }));
      assert.equal(loadConfig().authToken, null);
    } finally {
      if (previous === undefined) { delete process.env.HERDR_PLUGIN_CONFIG_DIR; } else { process.env.HERDR_PLUGIN_CONFIG_DIR = previous; }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
