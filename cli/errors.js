// Errors that the CLI reports cleanly (no stack trace). Exit codes: 1 = failure, 2 = usage error.

export class CliError extends Error {
  /**
   * @param {string} message what went wrong, phrased so the user (or agent) knows what to do
   * @param {{code?: string, exitCode?: number, details?: any}} [options]
   */
  constructor(message, { code = 'error', exitCode = 1, details } = {}) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export class UsageError extends CliError {
  constructor(message, details) {
    super(message, { code: 'usage', exitCode: 2, details });
    this.name = 'UsageError';
  }
}
