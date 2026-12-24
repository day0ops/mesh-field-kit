# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Istio mesh (ambient and sidecar) demo framework. Node.js/Bun CLI (`src/cli.js`) that provisions cloud infrastructure across AWS, GCP, and Azure (Terraform), installs Solo Istio on Kubernetes clusters, and deploys/tests feature use cases.

## Commands

```bash
# Install dependencies
bun install

# Run CLI (Makefile uses bun)
bun run src/cli.js <command>

# Key Makefile targets (all delegate to CLI)
make infra-provision PROFILE=eks-single-cluster   # Provision cloud infra
make infra-sleep PROFILE=eks-multi-cluster         # Scale EKS worker nodes to zero (infra-wake to restore)
make install-mesh INFRA=eks-single-cluster         # Install Istio mesh
make verify-mesh                                   # Verify installation
make list-usecases                                 # List use cases
make deploy-usecase USECASE=<name>                 # Deploy a use case
make infra-destroy PROFILE=<name>                  # Destroy infra
make all INFRA=<name>                              # Full provision + install

# Direct CLI usage
bun run src/cli.js base infra cloud list
bun run src/cli.js base infra cloud provision -p <name> [-y]
bun run src/cli.js base install --profile <name> --infra <name>
bun run src/cli.js usecase deploy -n <name>
bun run src/cli.js usecase clean -n <name>
bun run src/cli.js usecase test -n <name>
bun run src/cli.js app deploy -n <name>
bun run src/cli.js check-deps
```

## Required environment variables

```bash
export ENTERPRISE_ISTIO_LICENSE=<key>    # Required for install
export ISTIO_VERSION=1.30.3              # Optional, defaults to profile spec.mesh.istioVersion
export ISTIO_IMAGE=                      # Optional, Istio image tag (default is the Istio version with a -solo suffix); the profile's spec.mesh.image.tag wins
export ISTIO_REPO=                       # Optional, Istio image repository; the profile's spec.mesh.image.istioRepo wins
export HELM_ISTIO_REPO=                  # Optional, Istio Helm chart repository; the profile's spec.mesh.image.helmIstioRepo wins
export GATEWAY_API_VERSION=              # Optional, Gateway API release; the profile's spec.mesh.gatewayApiVersion wins

# vm-integration feature: ISTIO_IMAGE (or ISTIO_VERSION) and ISTIO_REPO above apply to the VM ztunnel unless config.istioImage / config.istioRepo is set

# usecase deploy: set to skip the automatic spec.tests run (the runbook lists each use case's tests under "Test it")
export DISABLE_TEST=

# ROSA infra profiles (rosa, eks-rosa providers) - also requires the rosa/oc CLIs
export RHCS_CLIENT_ID=                   # Red Hat Hybrid Cloud Console service account
export RHCS_CLIENT_SECRET=               # https://console.redhat.com/iam/service-accounts

# keycloak addon (required when the profile installs it)
export KEYCLOAK_ADMIN_USERNAME=          # Keycloak master realm bootstrap admin username
export KEYCLOAK_ADMIN_PASSWORD=          # Keycloak master realm bootstrap admin password
export KEYCLOAK_POSTGRES_USER=           # Postgres superuser backing Keycloak's DB
export KEYCLOAK_POSTGRES_PASSWORD=       # Postgres superuser password
export SOLO_UI_DEFAULT_PASSWORD=         # Required only when soloUIClients.enabled (solo-admin/solo-reader/solo-writer bootstrap password)
export GRAFANA_REALM_ADMIN_USERNAME=     # Optional, only used when a 'grafana' realm is configured (default: 'grafana-admin')
export GRAFANA_REALM_ADMIN_PASSWORD=     # Required only when a 'grafana' realm is configured

# telemetry addon, full mode (required when the profile installs it)
export GRAFANA_ADMIN_USERNAME=           # Grafana admin login username
export GRAFANA_ADMIN_PASSWORD=           # Grafana admin login password
```

## Style

- Don't soft-wrap `description` fields in usecase/feature/profile YAML — they don't render well on stdout.
- Don't add comments to usecase/profile YAML narrating what worked or didn't work (e.g. "confirmed live", "UNVERIFIED", debugging history). Keep comments concise and lean - state the constraint or non-obvious behavior, not the investigation that led to it.

## Architecture

### Four-layer config system

1. **Infra profiles** (`config/infra/*.yaml`) — cloud topology (provider, region, cluster count/roles). Kind: `InfraProfile`.
2. **Installation profiles** (`config/profiles/*.yaml`) — Istio version, mesh components, addons. Kind: `Profile`. References an infra profile via `spec.infra` and an environment via `spec.environment`.
3. **Environments** (`config/environments/*.yaml`) - domain names, DNS/TLS, per-cloud settings (region, image registries). Kind: `Environment`.
4. **Use case specs** (`config/usecases/**/*.yaml`) — sequences of features + apps to deploy for a demo scenario.

### Infra state

Provisioned infra state written to `._output/infra/<name>/state.yaml`. Kubeconfigs land in `._output/infra/<name>/kubeconfig/`. Env vars exported to `._output/infra/<name>/env.sh`.

### Feature system

`Feature` (base class in `src/lib/feature.js`) — subclasses implement `deploy()` and `cleanup()`. `AddonFeature` extends `Feature` and skips dataplane-mode namespace labeling (for infra addons like cert-manager).

`FeatureManager` (static registry) — features and addons register by name at startup via `features/index.js` and `addons/index.js`. Use cases reference features by registered name.

### Feature categories

- **Traffic management** (`features/traffic-management/`): gateway, request-routing, traffic-shifting, header-routing, fault-injection, retry-policy, service-entry, destination-rule, ingress-httproute, envoy-filter, grpc-routing, traffic-mirroring, redirect-rewrite
- **Security** (`features/security/`): waypoint, deny-all-policy, authorization-policy, egress-waypoint, egress-authorization, network-policy, peer-authentication, crl-enforcement
- **Multicluster** (`features/multicluster/`): global-service, segment, global-alias
- **Observability** (`features/observability/`): ztunnel-metrics, istiod-metrics, tracing-provider
- **Migration** (`features/migration/`): gloo-migrate-check, sidecar-cutover, enable-ambient
- **Hybrid** (`features/hybrid/`): vm-integration
- **Platform** (`features/platform/`): helm-release
- **Addons** (`addons/`): cilium, calico, cert-manager, external-dns, keycloak, solo-ui, kgateway, spire, telemetry, openshift-scc, aws-load-balancer-controller

Cross-cluster trust setup (root/intermediate CA generation, east-west gateway, cluster linking) is not part of the Feature registry - it lives in `src/lib/multicluster.js` (`CertificateManager`, `EastWestGateway`, `ClusterLinker`, `PeeringInstaller`) and runs as part of `base install` for multicluster profiles.

Each feature directory contains `index.js` (the Feature subclass) and optionally `config/` (YAML templates applied to the cluster).

### Adding a new feature

1. Create `features/<category>/<feature-name>/index.js` extending `Feature` with `deploy()` and `cleanup()`.
2. Add static YAML templates to `features/<category>/<feature-name>/config/` if needed.
3. Register in `features/index.js` via `FeatureManager.register('<name>', FeatureClass)`.

### Keep runbooks in sync

The runbook's env var table lists only what adapters declare via `envVars()`, and a use case contributes its features' `Feature.envVars()`. A feature that starts reading a new `process.env` var must override `envVars()` in the same change, and the var must be added to the list above.

A use case's runbook steps are not hand-written: `FeatureManager.plan()` replays a feature's `deploy()` or `cleanup()` with every `CommandRunner` call recorded instead of run, so the steps cannot drift from the code. A feature whose `deploy()` does work a recording cannot capture (local files, ssh, polling loops, decisions based on command output) must override `runbookDeploy()` / `runbookCleanup()` or branch on `this.dryRun`, and record the equivalent commands.

Each addon's `runbook.js` sidecar (next to `index.js`) hand-reconstructs its install/cleanup commands rather than executing the real code, so it silently drifts if not updated alongside the addon. When adding or changing an addon or feature's install steps, add/update its `runbook.js`/`buildRunbook()` in the same change.

### Adding a new use case

Create `config/usecases/<single-cluster|multi-cluster>/<category>/<use-case-name>.yaml` with:

```yaml
apiVersion: mesh.demo/v1
kind: UseCase
metadata:
  name: <display-name>
  description: <what this demonstrates>
spec:
  requires:
    applications:
      - name: bookinfo # from extras/applications/
        namespace: bookinfo
  features:
    - name: <registered-feature-name>
      config: {}
  tests: []
```

### Applications

Reusable demo apps in `extras/applications/<name>/<name>.yaml` (multi-doc YAML). Deployed via `UseCaseManager.deployApplication()` which labels the namespace for the requested dataplane mode (`ambient` by default, or `sidecar`).

### Provisioner

`cloud-provisioner/terraform-cloud-provisioner` (git submodule) — Terraform wrapper. `src/lib/provisioner-runners/terraform-cloud.js` orchestrates it. Infra profile YAML drives Terraform variable generation.

### Current use case tracking

Tracked in a ConfigMap (`mesh-feature-catalog-current-usecase` in `default` namespace). Deploying a new use case auto-cleans the previous one.
