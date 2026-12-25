import { describe, it, expect } from 'vitest';
import {
  isPrivateOrReservedIp,
  validateOutboundUrlSync,
  validateOutboundUrl,
  SsrfError,
} from './ssrf.js';

describe('isPrivateOrReservedIp', () => {
  it('blocks private, loopback, link-local, metadata, CGNAT, and reserved IPv4 addresses', () => {
    const blocked = [
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.255',
      '100.64.0.1',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.18.0.8',
      '172.31.255.255',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ];
    for (const ip of blocked) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }
  });

  it('blocks loopback, ULA, link-local, NAT64, multicast, and IPv4-mapped IPv6 addresses', () => {
    const blocked = [
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '::ffff:172.18.0.1',
      '::ffff:0:127.0.0.1',
      '::ffff:0:169.254.169.254',
      '2002:7f00:0001::1',
      '2002:a9fe:a9fe::1',
      '2001::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%eth0',
      '64:ff9b::127.0.0.1',
      'ff02::1',
      '2001:db8::1',
    ];
    for (const ip of blocked) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }
  });

  it('allows public IPv4 and IPv6 addresses', () => {
    const allowed = ['1.1.1.1', '8.8.8.8', '93.184.215.14', '2606:4700:4700::1111', '::ffff:93.184.215.14'];
    for (const ip of allowed) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });
});

describe('validateOutboundUrlSync', () => {
  it('accepts public HTTPS URLs', () => {
    expect(validateOutboundUrlSync('https://docs.klevar.ai/api/webhooks/notification-hub').hostname).toBe(
      'docs.klevar.ai',
    );
    expect(validateOutboundUrlSync('https://93.184.215.14/file.pdf').hostname).toBe('93.184.215.14');
  });

  it('rejects non-HTTPS schemes, credentials, localhost, Docker hostnames, and private IPs', () => {
    const invalid = [
      'http://docs.klevar.ai/hook',
      'file:///etc/passwd',
      'ftp://example.com/a.pdf',
      'https://user:pass@docs.klevar.ai/hook',
      'https://localhost/hook',
      'https://localhost./hook',
      'https://localhost../hook',
      'https://127.0.0.1../hook',
      'https://sub.localhost/hook',
      'https://[::ffff:0:169.254.169.254]/latest/meta-data/',
      'https://[2002:7f00:0001::1]/secret',
      'https://test-callback.local/hook',
      'https://service.internal/hook',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://shared-vpn:9000/v1/openvpn/status',
      'https://shared-redis:6379/',
      'https://127.0.0.1:3847/api/health',
      'https://169.254.169.254/latest/meta-data/',
      'https://172.18.0.8/internal',
      'https://[::1]/secret',
      'https://[::ffff:127.0.0.1]/secret',
    ];
    for (const url of invalid) {
      expect(() => validateOutboundUrlSync(url), `expected ${url} to throw`).toThrow(SsrfError);
    }
  });
});

describe('validateOutboundUrl', () => {
  it('blocks domains whose DNS resolves to a private IP', async () => {
    const fakeLookup = async () => [{ address: '172.18.0.5', family: 4 }];
    await expect(validateOutboundUrl('https://evil.example.com/file.pdf', fakeLookup)).rejects.toThrow(
      SsrfError,
    );
  });

  it('fails closed when DNS resolution errors or returns empty', async () => {
    const failingLookup = async () => {
      throw new Error('ENOTFOUND');
    };
    const emptyLookup = async () => [];

    await expect(validateOutboundUrl('https://missing.example.com/a.pdf', failingLookup)).rejects.toThrow(
      SsrfError,
    );
    await expect(validateOutboundUrl('https://empty.example.com/a.pdf', emptyLookup)).rejects.toThrow(
      SsrfError,
    );
  });

  it('allows domains whose DNS resolves strictly to public IPs', async () => {
    const publicLookup = async () => [{ address: '93.184.215.14', family: 4 }];
    const result = await validateOutboundUrl('https://cdn.example.com/invoice.pdf', publicLookup);
    expect(result.addresses).toEqual(['93.184.215.14']);
  });
});
