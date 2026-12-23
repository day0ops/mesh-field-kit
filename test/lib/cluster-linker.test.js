import { test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { readFileSync } from 'fs';
import yaml from 'js-yaml';
import { CommandRunner } from '../../src/lib/common.js';
import { DnsHelper } from '../../src/lib/dns.js';
import { IstioctlHelper } from '../../src/lib/istioctl.js';
import { ClusterLinker, onlyExpectedNodePortIssues } from '../../src/lib/multicluster.js';

let exec;
let published;
let values;
let serviceType;

beforeEach(() => {
  values = [];
  serviceType = 'LoadBalancer';
  spyOn(IstioctlHelper, 'resolve').mockResolvedValue(null);
  published = spyOn(DnsHelper, 'waitUntilPublished').mockResolvedValue();
  exec = spyOn(CommandRunner, 'exec').mockImplementation(async command => {
    if (/^helm|apply -f/.test(command)) {
      values.push(yaml.load(readFileSync(command.match(/-f (\S+)/)[1], 'utf8')));
    }
    if (command.includes('.spec.type')) return { stdout: serviceType };
    if (command.includes('.status.hostIP')) return { stdout: '10.1.2.3' };
    if (command.includes('.nodePort')) return { stdout: '31661' };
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

const link = (peeringRemoteValues, method = 'helm') =>
  new ClusterLinker({
    clusters: [
      { name: 'east', context: 'east' },
      { name: 'west', context: 'west' },
    ],
    method,
    helmRepo: 'repo',
    istioImage: '1.30.5-solo',
    peeringRemoteValues,
  }).deploy();

test('NodePort data plane works with a load balancer gateway', async () => {
  await link({ preferredDataplaneServiceType: 'nodeport', trustDomain: '{{cluster.name}}.local' });
  expect(values.map(v => v.remote.items[0])).toEqual([
    expect.objectContaining({
      cluster: 'west',
      address: 'west.elb.example.com',
      addressType: 'Hostname',
      preferredDataplaneServiceType: 'nodeport',
      trustDomain: 'west.local',
    }),
    expect.objectContaining({ cluster: 'east', address: 'east.elb.example.com' }),
  ]);
});

test('peering defaults to the load balancer data plane', async () => {
  await link({});
  expect(values[0].remote.items[0].preferredDataplaneServiceType).toBe('loadbalancer');
});

test('waits for every gateway hostname to be published before linking', async () => {
  published.mockImplementation(async () => expect(values).toEqual([]));
  await link({});
  expect(published.mock.calls.map(([hostname]) => hostname).sort()).toEqual([
    'east.elb.example.com',
    'west.elb.example.com',
  ]);
  expect(values).toHaveLength(2);
});

test('NodePort gateways are linked on a gateway node and the xDS NodePort', async () => {
  serviceType = 'NodePort';
  await link({});
  expect(values[0].remote.items[0]).toEqual(
    expect.objectContaining({
      cluster: 'west',
      address: '10.1.2.3',
      addressType: 'IPAddress',
      nodeport: 31661,
      preferredDataplaneServiceType: 'nodeport',
    })
  );
  expect(published).not.toHaveBeenCalled();
});

test('declarative linking uses the xDS NodePort of NodePort gateways', async () => {
  serviceType = 'NodePort';
  await link({}, 'declarative');
  const { addresses, listeners } = values[0].spec;
  expect(addresses).toEqual([{ type: 'IPAddress', value: '10.1.2.3' }]);
  expect(listeners.find(listener => listener.name === 'xds-tls').port).toBe(31661);
});

test('onlyExpectedNodePortIssues accepts the NodePort address warning alone', () => {
  const expected = `✅ License Check: license is valid
⚠  Gateway Check: found eastwest gateway issue(s)
     ⚠  istio-eastwest/istio-eastwest NodePort service reporting ClusterIP - node address discovery may have failed`;
  expect(onlyExpectedNodePortIssues(expected)).toBe(true);
  expect(onlyExpectedNodePortIssues(`${expected}\n❌ Peers Check: not connected`)).toBe(false);
  expect(onlyExpectedNodePortIssues('Error: could not reach cluster')).toBe(false);
});
