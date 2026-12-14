'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { configDir } = require('./config');
const { assertLiteralAllowed } = require('./host-policy');

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_NAME_LENGTH = 40;
const MAX_TOKEN_LENGTH = 512;
const MAX_HOSTS = 32;

class HostError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function slugify(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '');
  return slug || 'host';
}

// Accepts an http(s) origin only: no credentials, path, query or fragment. Returns it normalized.
function normalizeUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value).trim());
  } catch {
    throw new HostError('The URL is not valid.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HostError('The URL must start with http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new HostError('Put the token in the token field, not in the URL.');
  }
  try {
    assertLiteralAllowed(parsed.hostname);
  } catch (error) {
    throw new HostError(error.message);
  }
  return parsed.origin;
}

function validateToken(token) {
  if (token === undefined || token === null || token === '') {
    return null;
  }
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH || /[\r\n\0]/.test(token)) {
    throw new HostError('The token is not valid.');
  }
  return token;
}

class HostRegistry {
  constructor(dir = null) {
    this.dir = dir;
  }

  get root() {
    return this.dir || configDir();
  }

  get file() {
    return path.join(this.root, 'hosts.json');
  }

  tokenFile(id) {
    return path.join(this.root, 'hosts', `${id}.token`);
  }

  readAll() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(parsed) ? parsed.filter((entry) => entry && ID_PATTERN.test(entry.id) && typeof entry.url === 'string') : [];
    } catch {
      return [];
    }
  }

  writeAll(hosts) {
    fs.mkdirSync(this.root, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(hosts, null, 2)}\n`);
    fs.renameSync(tmp, this.file);
  }

  // The only shape that leaves the server: never the token itself.
  static publicView(host) {
    return { id: host.id, name: host.name, url: host.url, added_at: host.added_at, has_token: fs.existsSync(host.tokenPath) };
  }

  list() {
    return this.readAll().map((host) => HostRegistry.publicView({ ...host, tokenPath: this.tokenFile(host.id) }));
  }

  get(id) {
    const host = typeof id === 'string' ? this.readAll().find((entry) => entry.id === id) : null;
    return host ? { ...host, token: this.readToken(host.id) } : null;
  }

  readToken(id) {
    try {
      return fs.readFileSync(this.tokenFile(id), 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  add({ name, url, token }) {
    const label = typeof name === 'string' ? name.trim() : '';
    if (!label || label.length > MAX_NAME_LENGTH) {
      throw new HostError(`The name must be 1-${MAX_NAME_LENGTH} characters.`);
    }
    const origin = normalizeUrl(url);
    const secret = validateToken(token);
    const hosts = this.readAll();
    if (hosts.length >= MAX_HOSTS) {
      throw new HostError('Too many hosts.');
    }
    const base = slugify(label);
    let id = base;
    for (let n = 2; hosts.some((host) => host.id === id) || id === 'default'; n += 1) {
      id = `${base.slice(0, 28)}-${n}`;
    }
    const entry = { id, name: label, url: origin, added_at: new Date().toISOString() };
    if (secret) {
      fs.mkdirSync(path.dirname(this.tokenFile(id)), { recursive: true });
      fs.writeFileSync(this.tokenFile(id), `${secret}\n`, { mode: 0o600 });
      fs.chmodSync(this.tokenFile(id), 0o600);
    }
    this.writeAll([...hosts, entry]);
    return HostRegistry.publicView({ ...entry, tokenPath: this.tokenFile(id) });
  }

  remove(id) {
    const hosts = this.readAll();
    if (!hosts.some((host) => host.id === id)) {
      return false;
    }
    this.writeAll(hosts.filter((host) => host.id !== id));
    fs.rmSync(this.tokenFile(id), { force: true });
    return true;
  }
}

module.exports = { HostRegistry, HostError, normalizeUrl, validateToken, ID_PATTERN };
