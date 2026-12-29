import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../util/logger.js';
import { createOctokit } from './client.js';

function readConfig(fetch: typeof globalThis.fetch) {
  const github = createOctokit({ auth: 'fixture', baseUrl: 'https://api.example.test' });
  github.log.error = vi.fn();
  // Inject at the transport layer so both plugins still see Octokit's real request errors.
  return github.rest.repos.getContent({
    owner: 'owner',
    repo: 'repo',
    path: '.vor.yml',
    request: { fetch },
  });
}

describe('GitHub client request policy', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([400, 401, 403, 404, 422])('does not retry an ordinary HTTP %i', async (status) => {
    const fetch = vi.fn(async () => Response.json({ message: 'Request failed' }, { status }));
    await expect(readConfig(fetch)).rejects.toMatchObject({ status });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 502, message: 'Bad gateway', delayMs: 1000 },
    {
      status: 403,
      message: 'You have exceeded a secondary rate limit',
      headers: { 'retry-after': '2' },
      delayMs: 2000,
    },
  ])('recovers from HTTP $status after backoff', async ({ status, message, headers, delayMs }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(logger, 'warn').mockResolvedValue(undefined);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ message }, { status, headers }))
      .mockResolvedValueOnce(Response.json({ type: 'file' }));
    const result = readConfig(fetch);
    await vi.advanceTimersByTimeAsync(delayMs - 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    // Allow the queue to dispatch the retry after the server's wait window.
    await vi.advanceTimersByTimeAsync(100);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(result).resolves.toMatchObject({ data: { type: 'file' } });
  });

  it('stops after three retries when the primary rate limit persists', async () => {
    vi.spyOn(logger, 'warn').mockResolvedValue(undefined);
    const fetch = vi.fn(async () =>
      Response.json(
        { message: 'API rate limit exceeded' },
        { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '0' } },
      ),
    );
    await expect(readConfig(fetch)).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
