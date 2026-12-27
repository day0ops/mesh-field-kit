const STORAGE_SETTINGS = [
  'workload_storage_ksa_namespace',
  'workload_storage_ksa_name',
  'workload_storage_region',
  'workload_storage_force_destroy',
];

/**
 * Terraform variables for an S3 bucket per EKS cluster and the role that opens it.
 *
 * @param {object} settings - Merged infra profile settings for the EKS clusters
 * @returns {object} Terraform variables, empty when the storage is not enabled
 */
export function workloadStorageVars(settings) {
  if (!settings.enable_workload_storage) return {};

  const missing = ['workload_storage_ksa_namespace', 'workload_storage_ksa_name'].filter(
    key => !settings[key]?.length
  );
  if (missing.length) {
    throw new Error(`enable_workload_storage requires: ${missing.join(', ')}`);
  }

  const vars = { enable_workload_storage: true };
  for (const key of STORAGE_SETTINGS) {
    if (settings[key] !== undefined) vars[key] = settings[key];
  }
  return vars;
}
