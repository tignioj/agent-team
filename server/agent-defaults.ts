// Used both when a policy is first read and when comparing a rollback
// snapshot that predates creation of the row or addition of a capability.
export const policyDefaults = {
  version: 0, enabled: true, allow_model: false, allow_file: true, allow_app: true,
  daily: 200, per_member: 50, concurrent: 4, max_results: 8, daily_model_calls: 20000,
} as const;

export const limitDefaults = {
  version: 0, enabled: true, lock_config: false, allow_read: true, allow_model: true,
  allow_file: true, allow_app: true, allow_script: true, daily: 10000,
} as const;
