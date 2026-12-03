import { test, expect } from 'bun:test';
import { contextVar, contextVarName } from '../../../src/lib/runbook-adapters/context-var.js';

test('contextVarName upper-cases the cluster name', () => {
  expect(contextVarName('east')).toBe('EAST_CONTEXT');
});

test('contextVarName turns characters a shell identifier cannot hold into underscores', () => {
  expect(contextVarName('rosa-cluster')).toBe('ROSA_CLUSTER_CONTEXT');
});

test('contextVar is the variable reference', () => {
  expect(contextVar('eks-cluster')).toBe('$EKS_CLUSTER_CONTEXT');
});
