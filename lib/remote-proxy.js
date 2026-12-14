'use strict';

const http = require('node:http');
const https = require('node:https');
const { assertLiteralAllowed, createGuardedLookup, normalizeHostname } = require('./host-policy');

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;
const PROBE_MAX_BYTES = 64 * 1024;

const DROP_REQUEST_HEADERS = new Set([
  'host', 'cookie', 'authorization', 'origin', 'referer', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer',
  'transfer-encoding', 'proxy-authorization', 'proxy-connection', 'accept-encoding', 'forwarded',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip',
]);
const DROP_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2', 'connection', 'keep-alive', 'transfer-encoding', 'www-authenticate']);

function clientFor(url) {
  return url.protocol === 'https:' ? https : http;
}

function baseOptions(host, upstreamPath, lookup) {
  const url = new URL(host.url);
  assertLiteralAllowed(url.hostname);
  return {
    url,
    options: {
      protocol: url.protocol,
      hostname: normalizeHostname(url.hostname),
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: upstreamPath,
      lookup,
      agent: false,
      timeout: CONNECT_TIMEOUT_MS,
    },
  };
}

function forwardedHeaders(req, host, url, extra = {}) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers || {})) {
    if (!DROP_REQUEST_HEADERS.has(name.toLowerCase())) {
      headers[name] = value;
    }
  }
  headers.host = url.host;
  headers['accept-encoding'] = 'identity';
  if (host.token) {
    headers.authorization = `Bearer ${host.token}`;
  }
  return { ...headers, ...extra };
}

function describeFailure(error) {
  if (error && error.code === 'EHOSTDENIED') {
    return { status: 403, message: error.message };
  }
  const code = error && error.code ? ` (${error.code})` : '';
  return { status: 502, message: `The host is unreachable${code}.` };
}

function sendError(res, status, message) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ ok: false, message }));
}

// Forwards one HTTP request (SSE and other streams included) to a registered host.
function proxyHttp(req, res, host, upstreamPath, { lookup = createGuardedLookup() } = {}) {
  let target;
  try {
    target = baseOptions(host, upstreamPath, lookup);
  } catch (error) {
    const failure = describeFailure(error);
    sendError(res, failure.status, failure.message);
    return;
  }
  const { url, options } = target;
  const upstream = clientFor(url).request(
    { ...options, method: req.method, headers: forwardedHeaders(req, host, url) },
    (upstreamRes) => {
      const status = upstreamRes.statusCode || 502;
      if (status >= 300 && status < 400) {
        upstreamRes.resume();
        sendError(res, 502, 'The host answered with a redirect, which is refused.');
        return;
      }
      if (status === 401 || status === 403) {
        upstreamRes.resume();
        sendError(res, status, host.token ? 'The host rejected the token.' : 'The host requires a token.');
        return;
      }
      const headers = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (!DROP_RESPONSE_HEADERS.has(name.toLowerCase())) {
          headers[name] = value;
        }
      }
      const isStream = String(upstreamRes.headers['content-type'] || '').toLowerCase().startsWith('text/event-stream');
      if (!isStream) {
        if (Number(upstreamRes.headers['content-length']) > MAX_RESPONSE_BYTES) {
          upstreamRes.resume();
          sendError(res, 502, 'The host response is too large.');
          return;
        }
        let size = 0;
        upstreamRes.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            upstreamRes.destroy();
            res.destroy();
          }
        });
      }
      res.writeHead(status, headers);
      upstreamRes.pipe(res);
      upstreamRes.on('error', () => res.destroy());
      res.on('close', () => upstreamRes.destroy());
    },
  );
  upstream.on('timeout', () => upstream.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
  upstream.on('error', (error) => {
    const failure = describeFailure(error);
    sendError(res, failure.status, failure.message);
  });
  let sent = 0;
  req.on('data', (chunk) => {
    sent += chunk.length;
    if (sent > MAX_REQUEST_BYTES) {
      upstream.destroy();
      sendError(res, 413, 'The request body is too large.');
    }
  });
  req.on('aborted', () => upstream.destroy());
  req.pipe(upstream);
}

// Forwards a WebSocket upgrade: the upstream's 101 is relayed, then bytes flow both ways.
function proxyUpgrade(req, socket, host, upstreamPath, { lookup = createGuardedLookup() } = {}) {
  const refuse = (status, message) => {
    if (socket.writable) {
      socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\nX-Reason: ${message.replace(/[^\x20-\x7e]/g, '')}\r\n\r\n`);
    }
    socket.destroy();
  };
  let target;
  try {
    target = baseOptions(host, upstreamPath, lookup);
  } catch (error) {
    const failure = describeFailure(error);
    refuse(failure.status, failure.message);
    return;
  }
  const { url, options } = target;
  const headers = forwardedHeaders(req, host, url, {
    connection: 'Upgrade',
    upgrade: 'websocket',
    origin: url.origin,
  });
  const upstream = clientFor(url).request({ ...options, method: 'GET', headers });
  upstream.on('response', (response) => {
    response.resume();
    refuse(response.statusCode === 401 || response.statusCode === 403 ? response.statusCode : 502, 'The host refused the terminal connection.');
  });
  upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
    upstream.setTimeout(0);
    upstreamSocket.setTimeout(0);
    const lines = [`HTTP/1.1 101 Switching Protocols`];
    for (let i = 0; i < response.rawHeaders.length; i += 2) {
      if (response.rawHeaders[i].toLowerCase() !== 'set-cookie') {
        lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
      }
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (upstreamHead.length) {
      socket.write(upstreamHead);
    }
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
    const close = () => {
      socket.destroy();
      upstreamSocket.destroy();
    };
    socket.on('error', close);
    upstreamSocket.on('error', close);
    socket.on('close', close);
    upstreamSocket.on('close', close);
  });
  upstream.on('timeout', () => upstream.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
  upstream.on('error', (error) => {
    const failure = describeFailure(error);
    refuse(failure.status, failure.message);
  });
  socket.on('error', () => upstream.destroy());
  upstream.end();
}

// One GET /meta against a host (saved or not): the probe behind the status dot and Test button.
function probeHost({ url, token }, { lookup = createGuardedLookup() } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const finish = (result) => resolve({ ...result, latency_ms: Date.now() - started });
    let target;
    try {
      target = baseOptions({ url }, '/meta', lookup);
    } catch (error) {
      finish({ ok: false, state: 'denied', message: error.message });
      return;
    }
    const headers = { host: target.url.host, accept: 'application/json', 'accept-encoding': 'identity' };
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
    const request = clientFor(target.url).request({ ...target.options, method: 'GET', headers }, (response) => {
      const status = response.statusCode || 0;
      if (status === 401 || status === 403) {
        response.resume();
        finish({ ok: false, state: 'unauthorized', message: token ? 'The host rejected the token.' : 'The host requires a token.' });
        return;
      }
      if (status !== 200) {
        response.resume();
        finish({ ok: false, state: 'unreachable', message: status >= 300 && status < 400 ? 'The host answered with a redirect, which is refused.' : `The host answered HTTP ${status}.` });
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > PROBE_MAX_BYTES) {
          response.destroy();
          finish({ ok: false, state: 'unreachable', message: 'The host answered with too much data.' });
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const looksRight = body && typeof body === 'object' && 'clientBidi' in body;
          finish(looksRight ? { ok: true, state: 'online', message: 'Connected.' } : { ok: false, state: 'unreachable', message: 'That address does not look like herdr-web.' });
        } catch {
          finish({ ok: false, state: 'unreachable', message: 'That address does not look like herdr-web.' });
        }
      });
    });
    request.on('timeout', () => request.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    request.on('error', (error) => {
      const failure = describeFailure(error);
      finish({ ok: false, state: failure.status === 403 ? 'denied' : 'unreachable', message: failure.message });
    });
    request.end();
  });
}

module.exports = { proxyHttp, proxyUpgrade, probeHost, MAX_RESPONSE_BYTES };
