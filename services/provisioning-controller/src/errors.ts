export class ApprovalRequiredError extends Error {
  constructor(readonly approvalId: string) {
    super(`No recorded approval for ${approvalId}; nothing is planned without one.`);
    this.name = 'ApprovalRequiredError';
  }
}

export class ApprovalScopeError extends Error {
  constructor(
    readonly approvalId: string,
    readonly missing: readonly string[],
    /** Scopes the approval carries beyond the run's own set; only an exclusive check names any. */
    readonly extra: readonly string[] = []
  ) {
    const parts = [
      ...(missing.length > 0 ? [`does not cover: ${missing.join(', ')}`] : []),
      ...(extra.length > 0 ? [`carries scopes outside this run: ${extra.join(', ')}`] : []),
    ];
    super(`Approval ${approvalId} ${parts.join('; ')}.`);
    this.name = 'ApprovalScopeError';
  }
}

export class RegisterEntryMissingError extends Error {
  constructor(readonly tenantId: string) {
    super(`The tenant register has no entry for ${tenantId}.`);
    this.name = 'RegisterEntryMissingError';
  }
}

export class RegisterEntryInvalidError extends Error {
  constructor(
    readonly tenantId: string,
    readonly fields: readonly string[]
  ) {
    super(`Register entry for ${tenantId} is unusable: ${fields.join(', ')}.`);
    this.name = 'RegisterEntryInvalidError';
  }
}

/** A host entry point throws this when retrying cannot help; the step fails at once. */
export class PermanentStepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentStepError';
  }
}

/**
 * A host entry point throws this when the step has been asked of its host and the answer is not
 * in yet. The pass ends there, without a retry in the same pass: the next pass asks again.
 */
export class StepPendingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepPendingError';
  }
}

export class StateStoreUnreadableError extends Error {
  constructor(cause: unknown) {
    super('The state store could not be read; nothing was run.', { cause });
    this.name = 'StateStoreUnreadableError';
  }
}

export class StateStoreWriteError extends Error {
  constructor(cause: unknown) {
    super('The state store did not accept a record; the run stopped before acting on it.', {
      cause,
    });
    this.name = 'StateStoreWriteError';
  }
}

/** The state file is not one the store will read or write: a link, not a plain file, or open to others. */
export class StateFileUnsafeError extends Error {
  constructor(readonly problem: string) {
    super(`The state file is not safe to use: ${problem}.`);
    this.name = 'StateFileUnsafeError';
  }
}

export class StateCorruptError extends Error {
  constructor(
    readonly line: number,
    detail: string
  ) {
    super(`State file line ${line} is unusable: ${detail}.`);
    this.name = 'StateCorruptError';
  }
}

export class PlanOrderError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`The plan cannot be ordered: ${problems.join('; ')}.`);
    this.name = 'PlanOrderError';
  }
}

export class InvalidRunOptionsError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(`Unusable retry policy: ${fields.join(', ')}.`);
    this.name = 'InvalidRunOptionsError';
  }
}
