import { test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Logger } from '../../src/lib/common.js';
import { DnsHelper } from '../../src/lib/dns.js';

let isPublished;
let warn;

beforeEach(() => {
  isPublished = spyOn(DnsHelper, 'isPublished');
  warn = spyOn(Logger, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  isPublished.mockRestore();
  warn.mockRestore();
});

test('waitUntilPublished polls until the hostname is published', async () => {
  isPublished.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await DnsHelper.waitUntilPublished('gw.example.com', { interval: 1 });
  expect(isPublished).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
});

test('waitUntilPublished warns and continues when DNS cannot be checked', async () => {
  isPublished.mockRejectedValue(new Error('queryA ETIMEOUT'));
  await DnsHelper.waitUntilPublished('gw.example.com', { interval: 1 });
  expect(isPublished).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain('queryA ETIMEOUT');
});

test('waitUntilPublished gives up with a warning', async () => {
  isPublished.mockResolvedValue(false);
  await DnsHelper.waitUntilPublished('gw.example.com', { interval: 0 });
  expect(warn.mock.calls[0][0]).toContain('is not in DNS yet');
});
