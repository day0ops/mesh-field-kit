// src/lib/runbook-adapters/context-var.js

/**
 * Name of the shell variable holding a cluster's kube context, e.g. `east` -> EAST_CONTEXT.
 * Cluster names may contain characters a shell identifier cannot (`rosa-cluster`).
 */
export const contextVarName = clusterName =>
  `${clusterName.toUpperCase().replace(/\W/g, '_')}_CONTEXT`;

/** Reference to a cluster's context variable, as written in a command. */
export const contextVar = clusterName => `$${contextVarName(clusterName)}`;
