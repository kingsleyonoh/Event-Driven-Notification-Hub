import { renderTemplate } from '../templates/renderer.js';
import { AttachmentFetchError } from '../lib/errors.js';
import { validateOutboundUrl, SsrfError, type LookupFn } from '../lib/ssrf.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('attachments');

export interface AttachmentConfigEntry {
  filename_template: string;
  url_field: string;
  optional?: boolean;
}

export interface FetchedAttachment {
  filename: string;
  content_base64: string;
}

export interface FetchAttachmentsOptions {
  /** Override DNS lookup (primarily for deterministic unit tests). */
  lookupFn?: LookupFn;
  /** Override total attachment byte cap (defaults to SIZE_CAP_BYTES). */
  maxTotalBytes?: number;
}

const TIMEOUT_MS = 30_000;
const MAX_RETRIES = 1;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const SIZE_CAP_BYTES = 38 * 1024 * 1024; // 38 MB

/**
 * Resolve a dot-path against a payload object.
 * Returns the resolved value, or null if any segment is missing.
 */
function resolveDotPath(path: string, payload: Record<string, unknown>): unknown {
  const parts = path.split('.');
  let current: unknown = payload;
  for (const key of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return null;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current ?? null;
}

/**
 * Read a Response body incrementally while enforcing a strict maximum byte
 * budget so oversized upstream responses cannot OOM the container before the
 * cap triggers. Falls back to `response.arrayBuffer()` only when `response.body`
 * is absent (e.g. lightweight unit test stubs).
 */
async function readBoundedBody(
  response: Response,
  remainingBytes: number,
  url: string,
  retries: number,
): Promise<Buffer> {
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > remainingBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new AttachmentFetchError(
        `Attachment size cap exceeded (declared ${declared} bytes > remaining ${remainingBytes} bytes)`,
        {
          failed_url: url,
          reason: 'SIZE_CAP_EXCEEDED',
          attempted_retries: retries,
        },
      );
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let readBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;

        readBytes += value.byteLength;
        if (readBytes > remainingBytes) {
          await reader.cancel().catch(() => {});
          throw new AttachmentFetchError(
            `Attachment size cap exceeded (${readBytes} bytes > remaining ${remainingBytes} bytes)`,
            {
              failed_url: url,
              reason: 'SIZE_CAP_EXCEEDED',
              attempted_retries: retries,
            },
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    return Buffer.concat(chunks, readBytes);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > remainingBytes) {
    throw new AttachmentFetchError(
      `Attachment size cap exceeded (${buffer.byteLength} bytes > remaining ${remainingBytes} bytes)`,
      {
        failed_url: url,
        reason: 'SIZE_CAP_EXCEEDED',
        attempted_retries: retries,
      },
    );
  }
  return buffer;
}

/**
 * Validate URL + fetch with manual redirect re-validation and streaming byte cap,
 * keeping the AbortController timeout active throughout headers AND body download.
 */
async function fetchAndReadBounded(
  initialUrl: string,
  remainingBytes: number,
  lookupFn?: LookupFn,
): Promise<{
  buffer: Buffer | null;
  retries: number;
  lastError: string | null;
}> {
  let retries = 0;
  let lastError: string | null = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) retries = attempt;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      let currentUrl = initialUrl;
      let redirects = 0;
      let response: Response;

      while (true) {
        // Re-validate initial URL and every redirect target against SSRF rules.
        await validateOutboundUrl(currentUrl, lookupFn);

        response = await fetch(currentUrl, {
          signal: controller.signal,
          redirect: 'manual',
        });

        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers?.get?.('location');
          await response.body?.cancel?.().catch(() => {});
          if (!location) {
            return {
              buffer: null,
              retries,
              lastError: `HTTP ${response.status} redirect missing Location header`,
            };
          }
          redirects++;
          if (redirects > MAX_REDIRECTS) {
            return {
              buffer: null,
              retries,
              lastError: `Too many redirects (>${MAX_REDIRECTS})`,
            };
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }

        break;
      }

      if (response.ok) {
        const buffer = await readBoundedBody(response, remainingBytes, currentUrl, retries);
        return { buffer, retries, lastError: null };
      }

      await response.body?.cancel?.().catch(() => {});

      // 5xx → retry; 4xx → non-retryable
      if (response.status >= 500 && response.status < 600) {
        lastError = `HTTP ${response.status}`;
        continue;
      }

      return {
        buffer: null,
        retries,
        lastError: `HTTP ${response.status}`,
      };
    } catch (err) {
      if (err instanceof SsrfError) {
        // SSRF blocks must fail immediately without retrying.
        throw new AttachmentFetchError(
          `Blocked unsafe attachment URL: ${err.message}`,
          {
            failed_url: initialUrl,
            reason: 'SSRF_BLOCKED',
            attempted_retries: retries,
          },
        );
      }
      if (err instanceof AttachmentFetchError) {
        // Size-cap failures must not be retried.
        throw err;
      }
      lastError = err instanceof Error ? err.message : String(err);
      continue;
    } finally {
      clearTimeout(timer);
    }
  }

  return { buffer: null, retries, lastError };
}

/**
 * Fetch attachments for a notification according to a template's attachments_config.
 *
 * - Empty string URL values (e.g. `pdf_signed_url: ''` when a caller marks PDF
 *   generation non-required, CD-05) are skipped gracefully so the email still sends.
 * - Entries with `optional: true` also skip gracefully when the field is null/missing.
 * - All non-empty URLs are validated against SSRF rules (including redirect hops)
 *   and streamed with a strict cumulative size cap.
 *
 * @throws AttachmentFetchError on missing required url path, SSRF block, fetch failure, or size cap exceeded.
 */
export async function fetchAttachments(
  config: AttachmentConfigEntry[] | null | undefined,
  payload: Record<string, unknown>,
  options: FetchAttachmentsOptions = {},
): Promise<FetchedAttachment[]> {
  if (!config || config.length === 0) {
    return [];
  }

  const maxTotalBytes = options.maxTotalBytes ?? SIZE_CAP_BYTES;
  const results: FetchedAttachment[] = [];
  let totalBytes = 0;

  for (const entry of config) {
    const resolved = resolveDotPath(entry.url_field, payload);

    // CD-05: Empty/blank string URL (e.g. pdf_signed_url: '' when requirePdf=false)
    // skips this attachment gracefully instead of failing the entire email.
    if (typeof resolved === 'string' && resolved.trim().length === 0) {
      logger.info(
        { urlField: entry.url_field },
        'attachment url_field is empty string — skipping attachment gracefully',
      );
      continue;
    }

    if (resolved === null || resolved === undefined || typeof resolved !== 'string') {
      if (entry.optional === true && (resolved === null || resolved === undefined)) {
        logger.info(
          { urlField: entry.url_field },
          'optional attachment url_field missing — skipping attachment',
        );
        continue;
      }
      throw new AttachmentFetchError(
        `Attachment url_field '${entry.url_field}' did not resolve to a URL string in payload`,
        {
          failed_url: null,
          reason: 'URL_FIELD_MISSING',
          attempted_retries: 0,
        },
      );
    }

    const url = resolved.trim();
    const filename = renderTemplate(entry.filename_template, payload);
    const remainingBytes = maxTotalBytes - totalBytes;

    const { buffer, retries, lastError } = await fetchAndReadBounded(
      url,
      remainingBytes,
      options.lookupFn,
    );

    if (!buffer) {
      throw new AttachmentFetchError(
        `Failed to fetch attachment from ${url}: ${lastError ?? 'unknown error'}`,
        {
          failed_url: url,
          reason: 'FETCH_FAILED',
          attempted_retries: retries,
        },
      );
    }

    totalBytes += buffer.byteLength;

    results.push({
      filename,
      content_base64: buffer.toString('base64'),
    });
  }

  return results;
}
