// RustDesk click-only hosts send this intermediate LoginResponse before the operator decides.
export const FILE_APPROVAL_PROMPT = 'No Password Access';
export const FILE_APPROVAL_PENDING = { type: 'fileApprovalPending' } as const;
export const FILE_LOGIN_TIMEOUT_MS = 60_000;
export const FILE_APPROVAL_WAIT_MS = 120_000;
