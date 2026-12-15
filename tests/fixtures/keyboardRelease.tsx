import { useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useRemoteKeyboard } from '../../src/hooks/useRemoteKeyboard';
import { DEFAULT_DISPLAY_PREFS } from '../../src/lib/displayPrefs';
import type { ModifierMap } from '../../src/lib/keys';
import type { ClientMessage } from '../../src/lib/protocol';
import type { ConnectionPhase } from '../../src/types';

const result = { status: 'running', violations: [] as string[] };
document.addEventListener('securitypolicyviolation', event => result.violations.push(event.violatedDirective));
const mount = document.createElement('div');
document.body.append(mount);
const root = createRoot(mount);
const messages: ClientMessage[] = [];
const send = (message: ClientMessage) => messages.push(JSON.parse(JSON.stringify(message)));
let state = {
  menu: false,
  dialog: false,
  viewOnly: false,
  phase: 'live' as ConnectionPhase,
  shortcutModifier: 'Control' as 'Control' | 'Meta',
  swapCtrlMeta: false,
  modifierMap: undefined as ModifierMap | undefined,
  remotePlatform: undefined as string | undefined,
  useRemoteIme: false,
  filePaste: false,
  syncPaste: true,
};
const closeChrome = () => { state = { ...state, menu: false, dialog: false }; render(); };
let keyboard: ReturnType<typeof useRemoteKeyboard>;
let localClicks = 0;
let fullscreenToggles = 0;
let pastedFileNames: string[] = [];
let pasteRead: { isCurrent: () => boolean; resolve: (ready: boolean) => void } | null = null;
const syncClipboardBeforePaste = (isCurrent: () => boolean) => new Promise<boolean>(resolve => {
  pasteRead = { isCurrent, resolve };
});
const onPasteFiles = (clipboardData: DataTransfer | null) => {
  const files = Array.from(clipboardData?.files ?? []);
  if (!files.length) return false;
  pastedFileNames = files.map(file => file.name);
  return true;
};

function Fixture() {
  const captureRef = useRef<HTMLInputElement>(null);
  const chromeRef = useRef({ menu: state.menu, dialog: state.dialog });
  const phaseRef = useRef(state.phase);
  const displayPrefsRef = useRef({
    ...DEFAULT_DISPLAY_PREFS,
    viewOnly: state.viewOnly,
    useRemoteIme: state.useRemoteIme,
  });
  chromeRef.current = { menu: state.menu, dialog: state.dialog };
  phaseRef.current = state.phase;
  displayPrefsRef.current = {
    ...displayPrefsRef.current,
    viewOnly: state.viewOnly,
    useRemoteIme: state.useRemoteIme,
  };
  keyboard = useRemoteKeyboard({ send, closeChrome, toggleFullscreen: () => { fullscreenToggles++; },
    captureRef, chromeRef, phaseRef, displayPrefsRef, remotePlatform: state.remotePlatform,
    shortcutModifier: state.shortcutModifier, swapCtrlMeta: state.swapCtrlMeta, modifierMap: state.modifierMap,
    showCtrlAltDel: true,
    syncClipboardBeforePaste: state.syncPaste ? syncClipboardBeforePaste : undefined,
    onPasteFiles: state.filePaste ? onPasteFiles : undefined });
  return <main>
    <input ref={captureRef} data-testid="remote-capture" autoFocus
      onBlur={event => { keyboard.captureComposingRef.current = false; event.currentTarget.value = ''; }}
      onCompositionStart={() => { keyboard.captureComposingRef.current = true; }}
      onCompositionEnd={event => {
        keyboard.captureComposingRef.current = false;
        keyboard.lastCompositionEndAtRef.current = performance.now();
        keyboard.sendText(event.data);
      }} />
    <button data-testid="local-control" data-session-notice onClick={() => { localClicks++; }}>Local control</button>
  </main>;
}
function render() { flushSync(() => root.render(<Fixture />)); }

Object.assign(window, { keyboardResult: result, keyboardFixture: {
  messages, localClicks: () => localClicks, fullscreenToggles: () => fullscreenToggles,
  pastedFiles: () => pastedFileNames,
  clear() { messages.length = 0; fullscreenToggles = 0; pastedFileNames = []; pasteRead = null; },
  paste(fileNames: string[] = []) {
    const dt = new DataTransfer();
    for (const name of fileNames) dt.items.add(new File(['data'], name, { type: 'application/pdf' }));
    if (!fileNames.length) dt.setData('text/plain', 'hello');
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
    document.querySelector('input')!.dispatchEvent(event);
    return { defaultPrevented: event.defaultPrevented, pastedFiles: pastedFileNames };
  },
  finishPasteSync(ready = true) {
    const read = pasteRead;
    pasteRead = null;
    read?.resolve(ready);
    return read?.isCurrent();
  },
  setState(patch: Partial<typeof state>) { state = { ...state, ...patch }; render(); },
  blur() { window.dispatchEvent(new Event('blur')); },
  hidden(value: boolean) {
    if (value) Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    else delete (document as unknown as Record<string, unknown>).visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  },
  composing(value: boolean) { keyboard.captureComposingRef.current = value; },
  ime(type: string, data = '') {
    document.querySelector('input')!.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
  },
  key(type: string, options: KeyboardEventInit) {
    document.querySelector('input')!.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, ...options }));
  },
  unmount() { flushSync(() => root.render(null)); },
} });
render();
result.status = 'passed';
