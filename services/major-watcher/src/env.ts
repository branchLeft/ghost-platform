// The environment variable names src/cli.ts reads. See env.md.
export const CLI_ENV_VARS = {
  STATE_PATH: 'MAJOR_WATCHER_STATE_PATH',
  NTFY_URL: 'NTFY_URL',
  NTFY_TOKEN: 'NTFY_TOKEN',
  GITHUB_TOKEN: 'GITHUB_TOKEN',
  // Read only when a new major is found. See env.md#the-filing-variables.
  FILING_TOKEN: 'MAJOR_WATCHER_FILING_TOKEN',
  LAUNCH_ITEM: 'MAJOR_WATCHER_LAUNCH_ITEM',
} as const;
