'use strict';

const { BlockList, isIP } = require('net');

function parseIpRange(value) {
  if (typeof value !== 'string') return null;

  const [address, subnet, ...extra] = value.split('/');
  const version = isIP(address);
  if (!version || address.includes('%') || extra.length) return null;

  const prefix = subnet === undefined ? (version === 4 ? 32 : 128) : Number(subnet);
  if (subnet !== undefined && (!/^\d{1,3}$/.test(subnet) || prefix > (version === 4 ? 32 : 128))) {
    return null;
  }
  return { address, family: `ipv${version}`, prefix };
}

function createIpMatcher(ranges) {
  const addresses = new BlockList();
  for (const value of ranges) {
    const rule = parseIpRange(value);
    if (rule) addresses.addSubnet(rule.address, rule.prefix, rule.family);
  }
  return address => {
    const version = isIP(address);
    return version !== 0 && addresses.check(address, `ipv${version}`);
  };
}

function resolveClientIp(peer, forwardedFor, isTrustedProxy) {
  if (!isIP(peer)) return null;
  if (!isTrustedProxy(peer)) return peer;

  const hops = forwardedFor.split(',');
  // Only a trusted hop can vouch for the address immediately preceding it.
  for (let index = hops.length - 1; index >= 0; index--) {
    const hop = hops[index].trim();
    if (!isIP(hop)) return null;
    if (!isTrustedProxy(hop) || index === 0) return hop;
  }
  return null;
}

module.exports = { createIpMatcher, parseIpRange, resolveClientIp };
