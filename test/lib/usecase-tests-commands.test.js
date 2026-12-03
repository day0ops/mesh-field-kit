import { test, expect } from 'bun:test';
import { UseCaseTestRunner } from '../../src/lib/usecase-tests.js';
import { IstioctlHelper } from '../../src/lib/istioctl.js';

test('gatewayTarget prefers the step, then the ingress-httproute, then the gateway feature', () => {
  const spec = {
    features: [
      { name: 'gateway', config: { namespace: 'gw-ns', gatewayName: 'gw' } },
      { name: 'ingress-httproute', config: { gatewayNamespace: 'route-ns', gatewayName: 'edge' } },
    ],
  };
  expect(UseCaseTestRunner.gatewayTarget({ namespace: 'step-ns' }, spec)).toEqual({
    namespace: 'step-ns',
    gatewayName: 'edge',
  });
  expect(UseCaseTestRunner.gatewayTarget({}, spec)).toEqual({
    namespace: 'route-ns',
    gatewayName: 'edge',
  });
  expect(UseCaseTestRunner.gatewayTarget({}, { features: [spec.features[0]] })).toEqual({
    namespace: 'gw-ns',
    gatewayName: 'gw',
  });
});

test('gatewayTarget falls back to the default namespace and no name', () => {
  expect(UseCaseTestRunner.gatewayTarget({}, {})).toEqual({
    namespace: 'default',
    gatewayName: null,
  });
});

test('gatewayAddressCommands read the Gateway status, then its Service', () => {
  const [fromGateway, fromService] = UseCaseTestRunner.gatewayAddressCommands(
    'bookinfo',
    'bookinfo-gw',
    '$EAST_CONTEXT'
  );
  expect(fromGateway).toBe(
    "kubectl --context=$EAST_CONTEXT get gateway -n bookinfo -o jsonpath='{.items[0].status.addresses[0].value}'"
  );
  expect(fromService).toContain('-l gateway.networking.k8s.io/gateway-name=bookinfo-gw');
});

test('zcEndpointsCommand targets a global hostname or a service, in a cluster context', () => {
  expect(
    IstioctlHelper.zcEndpointsCommand({ hostname: 'a.mesh.internal', context: '$EAST_CONTEXT' })
  ).toBe('istioctl zc endpoints --hostname a.mesh.internal --context=$EAST_CONTEXT');
  expect(
    IstioctlHelper.zcEndpointsCommand({ service: 'reviews', serviceNamespace: 'bookinfo' })
  ).toBe('istioctl zc endpoints --service reviews --service-namespace bookinfo');
});
