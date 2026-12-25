import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchAttachments } from './attachments.js';
import { AttachmentFetchError } from '../lib/errors.js';

const publicLookup = async () => [{ address: '93.184.215.14', family: 4 }];

describe('fetchAttachments', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns empty array immediately when config is null/undefined/empty', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    expect(await fetchAttachments(null, { foo: 'bar' }, { lookupFn: publicLookup })).toEqual([]);
    expect(await fetchAttachments(undefined, { foo: 'bar' }, { lookupFn: publicLookup })).toEqual([]);
    expect(await fetchAttachments([], { foo: 'bar' }, { lookupFn: publicLookup })).toEqual([]);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('renders Handlebars filename_template against payload and returns base64 content', async () => {
    const body = new TextEncoder().encode('PDF DATA');
    const expectedB64 = Buffer.from(body).toString('base64');

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => body.buffer,
    });
    vi.stubGlobal('fetch', mockFetch);

    const config = [
      { filename_template: '{{invoice_number}}.pdf', url_field: 'pdf_signed_url' },
    ];
    const payload = {
      invoice_number: '1234',
      pdf_signed_url: 'https://example.com/signed/abc',
    };

    const result = await fetchAttachments(config, payload, { lookupFn: publicLookup });

    expect(result).toHaveLength(1);
    expect(result[0].filename).toBe('1234.pdf');
    expect(result[0].content_base64).toBe(expectedB64);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://example.com/signed/abc',
      expect.objectContaining({ signal: expect.anything(), redirect: 'manual' }),
    );
  });

  it('skips empty string url_field gracefully without throwing (CD-05)', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const config = [
      { filename_template: '{{invoice_number}}.pdf', url_field: 'pdf_signed_url' },
    ];
    const result = await fetchAttachments(
      config,
      { invoice_number: '1234', pdf_signed_url: '' },
      { lookupFn: publicLookup },
    );

    expect(result).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Whitespace-only URL also skipped gracefully
    const wsResult = await fetchAttachments(
      config,
      { invoice_number: '1234', pdf_signed_url: '   ' },
      { lookupFn: publicLookup },
    );
    expect(wsResult).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('skips missing optional attachment url_field gracefully', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const result = await fetchAttachments(
      [{ filename_template: 'x.pdf', url_field: 'pdf_signed_url', optional: true }],
      { invoice_number: '1234' },
      { lookupFn: publicLookup },
    );
    expect(result).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('resolves nested dot-paths in url_field; throws AttachmentFetchError when required path missing', async () => {
    const body = new TextEncoder().encode('NESTED');
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => body.buffer,
    });
    vi.stubGlobal('fetch', mockFetch);

    const okResult = await fetchAttachments(
      [{ filename_template: 'invoice.pdf', url_field: 'invoice.url' }],
      { invoice: { url: 'https://example.com/n' } },
      { lookupFn: publicLookup },
    );
    expect(okResult).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://example.com/n',
      expect.objectContaining({ signal: expect.anything(), redirect: 'manual' }),
    );

    // Missing required path → throws
    await expect(
      fetchAttachments(
        [{ filename_template: 'x.pdf', url_field: 'does.not.exist' }],
        { invoice: { url: 'https://example.com/n' } },
        { lookupFn: publicLookup },
      ),
    ).rejects.toThrow(AttachmentFetchError);
  });

  it('blocks SSRF URLs (http, loopback, private IP, metadata, internal Docker host, unsafe redirect)', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const unsafeUrls = [
      'http://example.com/a.pdf',
      'https://127.0.0.1:3847/api/health',
      'https://169.254.169.254/latest/meta-data/',
      'https://shared-vpn:9000/v1/openvpn/status',
      'https://[::ffff:127.0.0.1]/secret',
    ];

    for (const url of unsafeUrls) {
      await expect(
        fetchAttachments(
          [{ filename_template: 'x.pdf', url_field: 'u' }],
          { u: url },
          { lookupFn: publicLookup },
        ),
      ).rejects.toThrow(AttachmentFetchError);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Redirect to private IP must be blocked on hop 2 without fetching private IP
    const redirectMock = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data/' },
      }),
    );
    vi.stubGlobal('fetch', redirectMock);

    try {
      await fetchAttachments(
        [{ filename_template: 'x.pdf', url_field: 'u' }],
        { u: 'https://example.com/redirect' },
        { lookupFn: publicLookup },
      );
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AttachmentFetchError);
      expect((err as AttachmentFetchError).details.join(' ')).toContain('SSRF_BLOCKED');
    }
    expect(redirectMock).toHaveBeenCalledTimes(1);
  });

  it('streams response body and aborts immediately when byte cap is exceeded', async () => {
    let chunksPulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        controller.enqueue(new Uint8Array(64));
      },
    });

    const mockFetch = vi.fn().mockResolvedValue(new Response(stream, { status: 200 }));
    vi.stubGlobal('fetch', mockFetch);

    try {
      await fetchAttachments(
        [{ filename_template: 'big.pdf', url_field: 'u' }],
        { u: 'https://example.com/big' },
        { lookupFn: publicLookup, maxTotalBytes: 100 },
      );
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AttachmentFetchError);
      expect((err as AttachmentFetchError).details.join(' ')).toContain('SIZE_CAP_EXCEEDED');
    }
    // Aborted after 2 chunks (128 > 100) rather than reading forever
    expect(chunksPulled).toBeLessThanOrEqual(3);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('throws AttachmentFetchError with reason SIZE_CAP_EXCEEDED when total > 38MB', async () => {
    const twentyMb = new Uint8Array(20 * 1024 * 1024);

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => twentyMb.buffer,
    });
    vi.stubGlobal('fetch', mockFetch);

    const config = [
      { filename_template: 'a.pdf', url_field: 'a' },
      { filename_template: 'b.pdf', url_field: 'b' },
    ];
    const payload = {
      a: 'https://example.com/a',
      b: 'https://example.com/b',
    };

    try {
      await fetchAttachments(config, payload, { lookupFn: publicLookup });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AttachmentFetchError);
      const ae = err as AttachmentFetchError;
      const detailsStr = ae.details.join(' ');
      expect(detailsStr).toContain('SIZE_CAP_EXCEEDED');
    }
  });

  it('retries once on 503 then succeeds', async () => {
    const body = new TextEncoder().encode('RECOVERED');

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        arrayBuffer: async () => new ArrayBuffer(0),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: async () => body.buffer,
      });
    vi.stubGlobal('fetch', mockFetch);

    const config = [{ filename_template: 'x.pdf', url_field: 'u' }];
    const payload = { u: 'https://example.com/x' };

    const result = await fetchAttachments(config, payload, { lookupFn: publicLookup });

    expect(result).toHaveLength(1);
    expect(result[0].filename).toBe('x.pdf');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('throws AttachmentFetchError after retry exhausted', async () => {
    const mockFetch = vi.fn().mockRejectedValue(new TypeError('network fail'));
    vi.stubGlobal('fetch', mockFetch);

    const config = [{ filename_template: 'x.pdf', url_field: 'u' }];
    const payload = { u: 'https://example.com/x' };

    await expect(
      fetchAttachments(config, payload, { lookupFn: publicLookup }),
    ).rejects.toThrow(AttachmentFetchError);
    expect(mockFetch).toHaveBeenCalledTimes(2); // initial + 1 retry
  });
});
