'use strict';

const dns = require('node:dns');
const net = require('node:net');

const ALLOWED_V4 = [
  [[127, 0, 0, 0], 8],
  [[10, 0, 0, 0], 8],
  [[172, 16, 0, 0], 12],
  [[192, 168, 0, 0], 16],
  [[100, 64, 0, 0], 10],
];
const TAILSCALE_V6_PREFIX = [0xfd7a, 0x115c, 0xa1e0];

class TargetDeniedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TargetDeniedError';
    this.code = 'EHOSTDENIED';
  }
}

function parseV4(address) {
  const parts = address.split('.').map(Number);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
}

function inV4Subnet(octets, [base, bits]) {
  const toInt = (parts) => ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (toInt(octets) & mask) === (toInt(base) & mask);
}

// Expands any textual IPv6 form to eight 16-bit groups (null when malformed).
function parseV6(address) {
  let text = address.split('%')[0];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = parseV4(dotted[2]);
    if (!v4) {
      return null;
    }
    text = `${dotted[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) {
    return null;
  }
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) {
    return null;
  }
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail].map((group) => Number.parseInt(group, 16));
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}

// True for loopback, RFC1918, Tailscale CGNAT 100.64.0.0/10 and fd7a:115c:a1e0::/48.
function isAllowedAddress(address) {
  if (typeof address !== 'string') {
    return false;
  }
  if (net.isIPv4(address)) {
    const octets = parseV4(address);
    return octets !== null && ALLOWED_V4.some((subnet) => inV4Subnet(octets, subnet));
  }
  if (net.isIPv6(address)) {
    const groups = parseV6(address);
    if (!groups) {
      return false;
    }
    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
      const mapped = [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255];
      return ALLOWED_V4.some((subnet) => inV4Subnet(mapped, subnet));
    }
    if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) {
      return true;
    }
    return TAILSCALE_V6_PREFIX.every((value, index) => groups[index] === value);
  }
  return false;
}

function normalizeHostname(hostname) {
  return hostname.replace(/^\[|\]$/g, '');
}

// Synchronous check for a literal address; hostnames are only checkable once resolved.
function assertLiteralAllowed(hostname) {
  const bare = normalizeHostname(hostname);
  if (net.isIP(bare) && !isAllowedAddress(bare)) {
    throw new TargetDeniedError(`${bare} is outside the allowed ranges (loopback, private, Tailscale)`);
  }
}

// A dns.lookup replacement for http(s).request({ lookup }). It runs at connect time, so the
// address that is connected to is the address that was validated (no DNS rebinding window).
function createGuardedLookup(resolve = dns.lookup) {
  return (hostname, options, callback) => {
    const done = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : options || {};
    resolve(hostname, { ...opts, all: true }, (error, addresses) => {
      if (error) {
        done(error);
        return;
      }
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIPv6(addresses) ? 6 : 4 }];
      const bad = list.find((entry) => !isAllowedAddress(entry.address));
      if (bad || list.length === 0) {
        done(new TargetDeniedError(`${hostname} resolves outside the allowed ranges (loopback, private, Tailscale)`));
        return;
      }
      if (opts.all) {
        done(null, list);
        return;
      }
      done(null, list[0].address, list[0].family);
    });
  };
}

module.exports = { TargetDeniedError, isAllowedAddress, assertLiteralAllowed, createGuardedLookup, normalizeHostname };
