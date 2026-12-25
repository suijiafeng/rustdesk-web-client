import type { ClientMessage } from './control.ts';

// Used at startup; keep the transport encoder out of this runtime dependency.
export function isRemoteInput(message: ClientMessage): boolean {
  return message.type === 'mouse' || message.type === 'key' || message.type === 'text';
}
