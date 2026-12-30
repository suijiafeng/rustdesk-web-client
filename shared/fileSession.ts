import { hostCloseError } from './errors.ts';
import type { FileBlockHandler, FileTransferCommand, FileTransferEvent } from './fileTransfer.ts';
import { decodeFileEvent, fileCommandMessages, InvalidFileBlock } from './fileTransfer.ts';
import { HostPermission } from './peer.ts';
import type { DecodedHostMessage, HostMessage, PeerInfo } from './protoTypes.ts';
import { encodeMessage } from './protos.ts';

interface FileConnection {
  fileTransferSession?: boolean;
  fileTransferAllowed?: boolean;
  peerInfo?: Pick<PeerInfo, 'platform'>;
  stream: { sendRaw(data: Uint8Array): Promise<unknown> };
}

/** Shared Windows hosts can defer the opening directory until their current session is confirmed. */
export function fileSessionConfirmation(peer: PeerInfo): HostMessage | null {
  const sessions = peer.windows_sessions;
  if (!sessions) return null;
  const sid = sessions.current_sid;
  if (sid === undefined || !sessions.sessions?.some(session => session.sid === sid)) {
    throw new Error('The host did not identify its current Windows session.');
  }
  return { misc: { selected_sid: sid } };
}

/** File operations belong to the separately authenticated file session. */
export async function sendFileCommand(
  conn: FileConnection, command: FileTransferCommand, reply: (event: FileTransferEvent) => void,
  onValidated?: () => void,
): Promise<void> {
  let messages: HostMessage[];
  try {
    if (!conn.fileTransferSession || conn.fileTransferAllowed === false) {
      throw new Error('The host has not authorized a file transfer session.');
    }
    messages = fileCommandMessages(command, conn.peerInfo?.platform);
  } catch (error) {
    const id = command && typeof command === 'object' && 'id' in command ? command.id : 0;
    reply({
      type: 'fileEvent', action: 'error', id: Number.isSafeInteger(id) && id > 0 && id <= 0x7fffffff ? id : 0,
      fileNum: 0, message: error instanceof Error ? error.message : 'Invalid file transfer command.',
    });
    return;
  }
  onValidated?.();
  // Enqueue every frame of a command together so a following cancel cannot split them.
  await Promise.all(messages.map(message => conn.stream.sendRaw(encodeMessage(message))));
  if (command.action === 'block') {
    const length = messages[0]?.file_response?.block?.data?.byteLength;
    if (!length) throw new Error('Missing upload block');
    reply({ type: 'fileEvent', action: 'ack', id: command.id, offset: command.offset + length });
  }
}

export function readFileSessionEvent(message: DecodedHostMessage, conn: FileConnection, onBlock?: FileBlockHandler): FileTransferEvent | null {
  if (message.misc?.close_reason) throw hostCloseError(String(message.misc.close_reason));
  if (message.misc?.permission_info?.permission === HostPermission.File) {
    conn.fileTransferAllowed = message.misc.permission_info.enabled === true;
    if (!conn.fileTransferAllowed) throw new Error('The host disabled file transfer.');
  }
  try {
    return decodeFileEvent(message, onBlock);
  } catch (error) {
    if (!(error instanceof InvalidFileBlock)) throw error;
    return { type: 'fileEvent', action: 'error', id: error.id, fileNum: 0, message: error.message };
  }
}
