const SCHEDULE_SETTINGS = ['node_sleep_cron', 'node_wake_cron', 'node_sleep_timezone'];

/**
 * Terraform variables for the recurring EKS worker node sleep schedule.
 *
 * @param {object} settings - Merged infra profile settings for the EKS clusters
 * @param {number} minNodes - Resolved minimum worker node count
 * @returns {object} Terraform variables, empty when the schedule is not enabled
 */
export function nodeSleepScheduleVars(settings, minNodes) {
  if (!settings.enable_node_sleep_schedule) return {};

  if (minNodes !== 0) {
    throw new Error(
      `enable_node_sleep_schedule requires spec.settings.nodes.min: 0 (got ${minNodes})`
    );
  }

  const vars = { enable_node_sleep_schedule: true };
  for (const key of SCHEDULE_SETTINGS) {
    if (settings[key]) vars[key] = settings[key];
  }
  return vars;
}
