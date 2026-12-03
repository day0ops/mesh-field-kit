// addons/calico/runbook.js
import { contextVar } from '../../src/lib/runbook-adapters/context-var.js';

export function envVarsFor(_addonCfg, _clusterName) {
  return [];
}

export function envExportsFor(addonCfg, _profile, _env) {
  return [
    {
      name: 'CALICO_VERSION',
      value: addonCfg.version || '3.33.0',
      comment: 'Calico (Tigera operator) chart version',
    },
  ];
}

export async function generate(_subIndex, addonCfg, clusterName, _profile, _env) {
  const addon =
    addonCfg?.config && typeof addonCfg.config === 'object'
      ? { ...addonCfg, ...addonCfg.config }
      : addonCfg;
  const mode = addon.mode || 'chaining';
  const chainingTarget = addon.chainingTarget || 'AmazonVPC';
  const kubernetesProvider = addon.kubernetesProvider || 'EKS';
  const ctx = `${contextVar(clusterName)}`;

  const installationValues =
    mode === 'primary'
      ? `--set installation.kubernetesProvider="" \\
  --set installation.cni.type=Calico \\`
      : `--set installation.kubernetesProvider=${kubernetesProvider} \\
  --set installation.cni.type=${chainingTarget} \\`;

  return `Install Calico (via the Tigera operator) in ${mode} mode on the **${clusterName}** cluster.

\`\`\`bash
helm repo add projectcalico https://docs.tigera.io/calico/charts
helm repo update

helm upgrade --install calico projectcalico/tigera-operator \\
  --kube-context=${ctx} \\
  --version $CALICO_VERSION \\
  --namespace tigera-operator \\
  --create-namespace \\
  ${installationValues}
  --wait
\`\`\``;
}

export function cleanup(_addonCfg, clusterName) {
  const ctx = `${contextVar(clusterName)}`;
  return `\`\`\`bash
helm uninstall calico -n tigera-operator --kube-context=${ctx}
\`\`\``;
}
