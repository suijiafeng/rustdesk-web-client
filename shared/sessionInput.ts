import { isValidClipboardText } from './clipboardLimits.ts';
import { controlKeyEnum, type ClientMessage } from './control.ts';
import { qualityFields, qualityInputError } from './connectMessage.ts';
import { isTextChunk } from './inputText.ts';
import type { PeerInfo } from './peer.ts';

type Message<T extends ClientMessage['type']> = Extract<ClientMessage, { type: T }>;
const invalid = 'Invalid client message.';

const modifiers = new Set(['Control', 'Ctrl', 'Alt', 'Shift', 'Meta', 'Win', 'Super']);

function only(message: ClientMessage, ...fields: string[]): boolean {
  return Object.keys(message).every(key => key === 'type' || fields.includes(key));
}

function int32(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff;
}

function validMouse(message: Message<'mouse'>): boolean {
  if (!int32(message.x) || !int32(message.y)) return false;
  if (message.action === 'move' || message.action === 'wheel') return only(message, 'action', 'x', 'y');
  return (message.action === 'down' || message.action === 'up') &&
    (message.button === 'left' || message.button === 'middle' || message.button === 'right') &&
    only(message, 'action', 'x', 'y', 'button');
}

function validKey(message: Message<'key'>, peer?: PeerInfo): boolean {
  if (!only(message, 'action', 'mode', 'control', 'chr', 'rawCode', 'text', 'modifiers')) return false;
  const { action, mode, control, chr, rawCode, text } = message;
  if (action !== 'down' && action !== 'up' && action !== 'press' && !(action === undefined && text !== undefined)) return false;
  if (mode !== undefined && mode !== 'legacy' && mode !== 'map') return false;
  if (message.modifiers !== undefined && (!Array.isArray(message.modifiers) || message.modifiers.length > 4 ||
      !message.modifiers.every(mod => modifiers.has(mod)) ||
      new Set(message.modifiers.map(controlKeyEnum)).size !== message.modifiers.length)) return false;
  if ([control, chr, rawCode, text].filter(value => value !== undefined).length !== 1) return false;
  if (control !== undefined) {
    return controlKeyEnum(control) !== undefined &&
      (control !== 'CtrlAltDel' || peer?.platform?.trim().toLowerCase() === 'windows');
  }
  if (rawCode !== undefined) return mode === 'map' && Number.isInteger(rawCode) && rawCode >= 0 && rawCode <= 0xffffffff;
  if (mode === 'map') return false;
  if (chr !== undefined) return isTextChunk(chr) && Array.from(chr).length === 1;
  return isTextChunk(text);
}

function validDisplay(display: unknown, peer?: PeerInfo, activeDisplay?: number): boolean {
  // A host can report switch_display before refreshing the monitor list in peer_info.
  return int32(display) && display >= 0 &&
    (display === activeDisplay || !peer?.displays?.length || display < peer.displays.length);
}

export function isRemoteInput(message: ClientMessage): boolean {
  return message.type === 'mouse' || message.type === 'key' || message.type === 'text';
}

/** Check the actual wire values before scheduling, changing state, or encoding a host packet. */
export function sessionInputError(message: ClientMessage, peer?: PeerInfo, activeDisplay?: number): string | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return invalid;
  switch (message.type) {
    // These have dedicated validators in the connect and file handlers.
    case 'connect':
    case 'fileCommand':
      return;
    case 'ping':
      return only(message, 'seq', 'clientTs') &&
        (message.seq === undefined || (Number.isSafeInteger(message.seq) && message.seq >= 0)) &&
        (message.clientTs === undefined || (Number.isFinite(message.clientTs) && message.clientTs >= 0 &&
          message.clientTs <= Number.MAX_SAFE_INTEGER)) ? undefined : invalid;
    case 'disconnect':
    case 'keepAlive':
    case 'restart':
    case 'refresh':
      return only(message) ? undefined : invalid;
    case 'fileWindowAck':
      return only(message, 'seq') && Number.isSafeInteger(message.seq) && message.seq > 0 ? undefined : invalid;
    case 'delayAck':
      return only(message, 'id') && message.id !== undefined && Number.isSafeInteger(message.id) && message.id > 0 ? undefined : invalid;
    case 'cursorRequest':
      return only(message, 'id') && typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 128 &&
        !/[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(message.id) ? undefined : invalid;
    case 'privacy':
    case 'audio':
    case 'followWindow':
    case 'lockAfterSessionEnd':
      return only(message, 'enabled') && typeof message.enabled === 'boolean' ? undefined : invalid;
    case 'resolution':
      return only(message, 'display', 'width', 'height') && validDisplay(message.display, peer, activeDisplay) &&
        int32(message.width) && message.width > 0 && int32(message.height) && message.height > 0 ? undefined : invalid;
    case 'switchDisplay':
      return only(message, 'display') && validDisplay(message.display, peer) ? undefined : invalid;
    case 'captureDisplay':
      return only(message, 'display') && (message.display === null ||
        validDisplay(message.display, peer, activeDisplay)) ? undefined : invalid;
    case 'quality':
      if (!only(message, ...qualityFields) || !qualityFields.some(key => key !== 'customQuality' && message[key] !== undefined)) return invalid;
      return qualityInputError(message);
    case 'mouse':
      return validMouse(message) ? undefined : invalid;
    case 'key':
      return validKey(message, peer) ? undefined : invalid;
    case 'text':
      return only(message, 'text') && isTextChunk(message.text) ? undefined : invalid;
    case 'clipboard':
      // Older clients included an image alongside a text caption. Only forward the caption.
      return only(message, 'text', 'image') && isValidClipboardText(message.text) &&
        (!('image' in message) || (typeof message.image === 'string' && message.text !== '')) ? undefined : invalid;
    case 'mediaOffer':
      return only(message, 'sdp') && typeof message.sdp === 'string' && message.sdp.length > 0 &&
        message.sdp.length <= 32 * 1024 ? undefined : invalid;
    case 'mediaIce':
      return only(message, 'candidate', 'mid') && typeof message.candidate === 'string' &&
        message.candidate.length > 0 && message.candidate.length <= 2 * 1024 &&
        typeof message.mid === 'string' && message.mid.length <= 64 ? undefined : invalid;
    case 'mediaFallback':
      return only(message, 'reason') &&
        (message.reason === undefined || (typeof message.reason === 'string' && message.reason.length <= 64))
        ? undefined : invalid;
    default: {
      const exhaustive: never = message;
      void exhaustive;
      return invalid;
    }
  }
}
