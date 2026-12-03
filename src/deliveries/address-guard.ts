import { lookup as dnsLookup } from 'node:dns';
import { lookup as dnsLookupAsync } from 'node:dns/promises';
import { BlockList, isIP, type LookupFunction } from 'node:net';

// SSRF guard. Endpoint URLs are caller input and we connect to them from
// inside our own network, so loopback, private and link-local ranges are out.
const blocked = new BlockList();
const ranges: Array<[string, number, 'ipv4' | 'ipv6']> = [
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['::1', 128, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
];
for (const [network, prefix, family] of ranges) {
  blocked.addSubnet(network, prefix, family);
}

export class PrivateAddressError extends Error {
  constructor(host: string) {
    super(`${host} is a private or local address`);
  }
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

export function hostOf(url: string): string {
  return new URL(url).hostname.replace(/^\[|\]$/g, '');
}

// Goes into http.request as `lookup`, so the address we check is the address
// the socket connects to. Resolving first and connecting later would leave
// room for DNS rebinding.
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, options, (error, address, family) => {
    if (!error) {
      const addresses =
        typeof address === 'string'
          ? [address]
          : address.map((entry) => entry.address);
      if (addresses.some(isPrivateAddress)) {
        error = new PrivateAddressError(hostname);
      }
    }
    callback(error, address, family);
  });
};

// Only for a clear error at registration time. publicLookup is the real check.
export async function assertPublicUrl(url: string): Promise<void> {
  const host = hostOf(url);
  const addresses = isIP(host)
    ? [host]
    : (await dnsLookupAsync(host, { all: true })).map((entry) => entry.address);
  if (addresses.some(isPrivateAddress)) throw new PrivateAddressError(host);
}
