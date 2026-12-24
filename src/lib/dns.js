import { resolve4, resolveNs, Resolver } from 'dns/promises';
import { Logger, waitFor } from './common.js';

const POLL_INTERVAL_MS = 10_000;
const POLL_MAX = 60;
const NOT_PUBLISHED = new Set(['ENOTFOUND', 'ENODATA']);

export class DnsHelper {
  /**
   * Resolve a hostname against its zone's own nameservers, so no resolver caches the answer.
   *
   * @param {string} hostname
   * @returns {Promise<boolean>} true once every nameserver returns a record
   * @throws {Error} when the nameservers cannot be found or queried
   */
  static async isPublished(hostname) {
    const nameservers = await this.findNameservers(hostname);
    const answers = await Promise.all(
      nameservers.map(async nameserver => {
        const resolver = new Resolver({ timeout: 3000, tries: 2 });
        resolver.setServers([(await resolve4(nameserver))[0]]);
        try {
          return (await resolver.resolve4(hostname)).length > 0;
        } catch (error) {
          if (NOT_PUBLISHED.has(error.code)) return false;
          throw error;
        }
      })
    );
    return answers.every(Boolean);
  }

  /**
   * Find the nameservers of the closest parent zone.
   *
   * @param {string} hostname
   * @returns {Promise<string[]>}
   */
  static async findNameservers(hostname) {
    const labels = hostname.split('.');
    for (let i = 1; i < labels.length - 1; i++) {
      try {
        const nameservers = await resolveNs(labels.slice(i).join('.'));
        if (nameservers.length > 0) return nameservers;
      } catch (error) {
        if (!NOT_PUBLISHED.has(error.code)) throw error;
      }
    }
    throw new Error(`no nameservers found for ${hostname}`);
  }

  /**
   * Wait for a new hostname to be published. A lookup before then can leave a "not found" answer
   * in the caller's DNS cache for many minutes. Warns instead of failing when it cannot be checked.
   *
   * @param {string} hostname
   * @param {object} [options]
   * @param {number} [options.interval] - polling interval in ms
   * @returns {Promise<void>}
   */
  static async waitUntilPublished(hostname, { interval = POLL_INTERVAL_MS } = {}) {
    for (let attempt = 0; attempt < POLL_MAX; attempt++) {
      let published;
      try {
        published = await this.isPublished(hostname);
      } catch (error) {
        Logger.warn(`Could not check DNS for ${hostname}: ${error.message}`);
        return;
      }
      if (published) return;

      if (attempt === 0) Logger.info(`Waiting for DNS to publish ${hostname}...`);
      await waitFor(interval);
    }
    Logger.warn(`${hostname} is not in DNS yet, peers may take longer to connect`);
  }
}
