import { assertPublicUrl, hostOf, isPrivateAddress } from './address-guard.js';

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    'not-an-address',
  ])('blocks %s', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each([
    '8.8.8.8',
    '172.15.255.255',
    '172.32.0.1',
    '192.169.0.1',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
  ])('allows %s', (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });
});

describe('hostOf', () => {
  it('removes the brackets around an IPv6 address', () => {
    expect(hostOf('http://[::1]:8080/hook')).toBe('::1');
    expect(hostOf('https://example.com/hook')).toBe('example.com');
  });
});

describe('assertPublicUrl', () => {
  it('rejects an address written directly in the URL', async () => {
    await expect(assertPublicUrl('http://10.0.0.5/hook')).rejects.toThrow(
      '10.0.0.5 is a private or local address',
    );
    await expect(
      assertPublicUrl('http://8.8.8.8/hook'),
    ).resolves.toBeUndefined();
  });

  it('rejects a name that resolves to a local address', async () => {
    await expect(assertPublicUrl('http://localhost/hook')).rejects.toThrow(
      'localhost is a private or local address',
    );
  });
});
