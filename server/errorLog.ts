import { describeFailure } from '../shared/logFailure.ts';

export function logGatewayIssue(event: string, error?: unknown, status?: number) {
  console.error(JSON.stringify({
    time: new Date().toISOString(), source: 'gateway', level: status && status < 500 ? 'warning' : 'error',
    event, ...(error !== undefined && { failure: describeFailure(error) }), httpStatus: status,
  }));
}

export function logSessionReply(payload: Record<string, unknown>) {
  if (payload.type === 'error' || (payload.type === 'status' && payload.state === 'error')) {
    logGatewayIssue('session.error', typeof payload.code === 'string' ? payload : payload.message ?? payload.detail);
  } else if (payload.type === 'fileEvent' && payload.action === 'error') {
    logGatewayIssue('session.file_transfer', payload.message);
  } else if (payload.type === 'audioDenied' || (payload.type === 'restartResult' && payload.sent === false) ||
    (payload.type === 'privacyResult' && payload.failed === true)) {
    logGatewayIssue('session.' + payload.type);
  }
}
