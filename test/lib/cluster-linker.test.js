import { test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { readFileSync } from 'fs';
import yaml from 'js-yaml';
import { CommandRunner } from '../../src/lib/common.js';
import { DnsHelper } from '../../src/lib/dns.js';
import { IstioctlHelper } from '../../src/lib/istioctl.js';
import { ClusterLinker } from '../../src/lib/multicluster.js';

let exec;
let published;
let values;

beforeEach(() => {
  values = [];
  spyOn(IstioctlHelper, 'resolve').mockResolvedValue(null);
  published = spyOn(DnsHelper, 'waitUntilPublished').mockResolvedValue();
  exec = spyOn(CommandRunner, 'exec').mockImplementation(async command => {
    if (command.startsWith('helm')) {
      values.push(yaml.load(readFileSync(command.match(/-f (\S+)/)[1], 'utf8')));
    }
    if (command.includes('.spec.type')) return { stdout: 'LoadBalancer' };
    if (command.includes('loadBalancer.ingress')) {
      return { stdout: `${command.match(/--context=(\S+)/)[1]}.elb.example.com` };
    }
    return { stdout: '' };
  });
});

afterEach(() => {
  exec.mockRestore();
  published.mockRestore();
  IstioctlHelper.resolve.mockRestore();
});

const link = peeringRemoteValues =>
  new ClusterLinker({
    clusters: [
      { name: 'east', context: 'east' },
      { name: 'west', context: 'west' },
    ],
    method: 'helm',
    helmRepo: 'repo',
    istioImage: '1.30.5-solo',
    peeringRemoteValues,
  }).deploy();

test('waits for every gateway hostname to be published before linking', async () => {
  published.mockImplementation(async () => expect(values).toEqual([]));
  await link({});
  expect(published.mock.calls.map(([hostname]) => hostname).sort()).toEqual([
    'east.elb.example.com',
    'west.elb.example.com',
  ]);
  expect(values).toHaveLength(2);
});
