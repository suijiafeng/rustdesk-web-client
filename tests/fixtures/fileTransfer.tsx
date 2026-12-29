import { createRoot } from 'react-dom/client';
import App from '../../src/App';
import '../../src/index.css';
import { upsertRecentDevice } from '../../src/lib/devices';
import { defaultVault, EMPTY_VAULT_PROFILE, VAULT_STORAGE_KEY, VaultManager } from '../../src/lib/vault';
import type { ClientMessage } from '../../src/lib/protocol';
import { decodeFileBlockFrame, encodeFileBlockFrame } from '../../shared/fileBlockFrame';
import type { FileTransferEvent } from '../../shared/fileTransfer';
import { Buffer } from 'buffer';
import { desktopFrame } from './desktopFrame.mjs';

const name = '测试 日本語 - a long download name that should stay inside the transfer panel.bin';
const hostname = 'Fixture-' + 'remote-workstation-'.repeat(5) + '01';
const data = Uint8Array.from({ length: 160000 }, (_, i) => i % 251);
const uploaded = new Map<string, Uint8Array>();
let uploadAttempts = 0;
let acceptUpload: (() => void) | undefined;
let failTransfer: () => void;
let holdDownload = false;
let continueDownload: (() => void) | null = null;
let filesClosed = false;
let lastFileSeq = 0;
let interruptedJob = 0;
let finishResume: (() => void) | undefined;
let approveFileLogin: (() => void) | undefined;
let desktopClosed = false;
let desktopConnection: Socket | undefined;
let fileConnection: Socket | undefined;
const fileBinary = (window as Window & { fileBinary?: boolean }).fileBinary === true;
const dropDesktop = (window as Window & { dropDesktopDuringDownload?: boolean }).dropDesktopDuringDownload === true;
const fileScreenLock = (window as Window & { fileScreenLock?: boolean }).fileScreenLock;
const resumePassword = fileScreenLock ? 'new' : (window as Window & { resumePassword?: string }).resumePassword;
const filePassword = resumePassword && !fileScreenLock ? 'files-only' : undefined;
const resumeGateway = (window as Window & { resumeGateway?: 'cancel' | 'retry' }).resumeGateway;
const gatewayLogins: { token: string; signal?: AbortSignal | null; finish: () => void }[] = [];
let gatewayRenewed = false;
let resumeLogins = 0;
let desktopLogins = 0;
let focusLeaked = false;
let created: Blob | undefined;
const objectURL = URL.createObjectURL.bind(URL);
URL.createObjectURL = object => {
  if (object instanceof Blob && object.type === 'application/octet-stream') created = object;
  return objectURL(object);
};
class Socket {
  static OPEN = 1;
  readyState = 0;
  isFile = false;
  uploadPath = '';
  incoming = new Uint8Array(0);
  onopen?: () => void;
  onmessage?: (event: MessageEvent) => void;
  onclose?: () => void;
  constructor() { setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 5); }
  emit(message: object) { queueMicrotask(() => this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) }))); }
  send(text: string | Uint8Array) {
    const m: ClientMessage = typeof text === 'string' ? JSON.parse(text) : decodeFileBlockFrame(text, 'upload');
    if (m.type === 'connect') {
      this.isFile = !!m.fileTransfer;
      if (!this.isFile) { desktopLogins++; desktopConnection = this; }
      else {
        if (!!m.fileBinary !== fileBinary) throw new Error('Unexpected file protocol');
        if (!m.clientSeq || m.clientSeq <= lastFileSeq) throw new Error('File login reused a stale clientSeq');
        lastFileSeq = m.clientSeq;
        fileConnection = this;
        filesClosed = false;
        if (resumeGateway && interruptedJob) {
          resumeLogins++;
          if (m.token) throw new Error('File resume sent the raw gateway token over the socket');
          if (!gatewayRenewed) {
            this.emit({ type: 'error', code: 'GATEWAY_TOKEN_INVALID', stage: 'admission', detail: '' });
            return;
          }
        } else if (resumePassword && (interruptedJob || desktopLogins)) {
          if (interruptedJob) resumeLogins++;
          const expected = interruptedJob ? resumePassword : filePassword;
          if (expected && m.password !== expected) {
            this.emit({ type: 'error', code: 'PASSWORD_INVALID', stage: 'login', detail: 'Wrong password' });
            return;
          }
        }
      }
      const accept = () => {
        this.emit({ type: 'peer', platform: 'Linux', version: '1.5.3', hostname, currentDisplay: 0,
          displays: [], fileTransferAllowed: true, fileTransferSession: this.isFile, fileBinary: this.isFile && fileBinary });
        this.emit({ type: 'status', state: 'live' });
        if (this.isFile) this.emitDir('/home/test');
        else queueMicrotask(() => this.onmessage?.(new MessageEvent('message', { data: desktopFrame() })));
      };
      if (this.isFile && !desktopLogins) {
        approveFileLogin = accept;
        this.emit({ type: 'fileApprovalPending' });
      } else accept();
    } else if (m.type === 'fileCommand') {
      if (!this.isFile) throw new Error('File operation on the desktop connection');
      const reply = (event: FileTransferEvent) => this.emit(event);
      if (m.action === 'upload' || m.action === 'download') {
        failTransfer = () => reply({ type: 'fileEvent', action: 'error', id: m.id, fileNum: 0,
          message: 'Permission denied: ' + m.path.repeat(6) });
      }
      const saved = uploaded.get('/home/test/' + name)!;
      switch (m.action) {
        case 'list': this.emitDir(m.path); break;
        case 'upload': {
          uploadAttempts++;
          this.uploadPath = m.path;
          this.incoming = new Uint8Array(0);
          const accept = () => reply({ type: 'fileEvent', action: 'confirm', id: m.id, fileNum: 0, skip: false });
          if (m.path === '/home/test/' + name) acceptUpload = accept;
          else accept();
          break;
        }
        case 'block': {
          if (fileBinary !== (m.data instanceof Uint8Array)) throw new Error('Incorrect upload format');
          if (this.incoming.length !== m.offset) throw new Error('Incorrect upload offset');
          const bytes = typeof m.data === 'string' ? Buffer.from(m.data, 'base64') : m.data;
          this.incoming = new Uint8Array(Buffer.concat([this.incoming, bytes]));
          reply({ type: 'fileEvent', action: 'ack', id: m.id, offset: this.incoming.length });
          break;
        }
        case 'finish':
          uploaded.set(this.uploadPath, this.incoming);
          reply({ type: 'fileEvent', action: 'done', id: m.id, fileNum: 1 });
          break;
        case 'download': {
          if (m.path !== '/home/test/' + name) throw new Error('Incorrect download target');
          const metadata = () => {
            reply({ type: 'fileEvent', action: 'directory', id: m.id, path: '', entries: [this.entry('', saved.length)] });
            reply({ type: 'fileEvent', action: 'digest', id: m.id, fileNum: 0, size: saved.length, modified: 10, upload: false });
          };
          if (holdDownload) continueDownload = metadata;
          else metadata();
          break;
        }
        case 'cancel':
          continueDownload = null;
          break;
        case 'confirm': {
          const sendBlock = (data: Uint8Array) => {
            const block = { type: 'fileEvent', action: 'block', id: m.id, fileNum: 0 } as const;
            if (!fileBinary) return reply({ ...block, data: Buffer.from(data).toString('base64') });
            const frame = encodeFileBlockFrame({ ...block, data });
            queueMicrotask(() => this.onmessage?.(new MessageEvent('message', { data: frame.buffer })));
          };
          if (!dropDesktop && m.offset === undefined) {
            sendBlock(saved.subarray(0, 131072));
            break;
          }
          if (!dropDesktop && m.offset !== 65536) throw new Error('Incorrect resume offset');
          if (!dropDesktop && !interruptedJob) {
            interruptedJob = m.id;
            queueMicrotask(() => this.close());
            break;
          }
          if (interruptedJob && m.id <= interruptedJob) throw new Error('Reused download job ID');
          const finishDownload = () => {
            for (let i = m.offset ?? 0; i < saved.length; i += 131072) {
              sendBlock(saved.subarray(i, i + 131072));
            }
            reply({ type: 'fileEvent', action: 'done', id: m.id, fileNum: 1 });
          };
          if (dropDesktop) {
            desktopConnection?.close();
            void until(() => byId('file-desktop-disconnected'), 'Desktop disconnect closed the file panel').then(finishDownload)
              .catch(error => { result.fileResult = { status: 'failed', message: String(error) }; });
          } else finishResume = finishDownload;
          break;
        }
      }
    } else if (m.type === 'key' && (result.filePanelFailure || document.querySelector('.file-transfer'))) focusLeaked = true;
  }
  entry(label: string, size = 0) { return { name: label, size, modified: 10, hidden: false, kind: 'file' as const }; }
  emitDir(path: string) {
    const largeDirectory = !desktopLogins && !fileScreenLock && !resumeGateway;
    const entries = largeDirectory && path === '/home/test'
      ? [{ ...this.entry('subfolder'), kind: 'directory' },
        ...Array.from({ length: 127 }, (_, i) => ({ ...this.entry('team-' + (i + 1)), kind: 'directory' })),
        this.entry('café.txt'.normalize('NFD')),
        ...Array.from({ length: 1999 }, (_, i) => this.entry(`report-${i + 1}.txt`))]
      : largeDirectory && /^\/home\/test\/team-\d+$/.test(path) ? [{ ...this.entry('inside'), kind: 'directory' }]
      : largeDirectory ? [this.entry(name)]
      : Array.from(uploaded).filter(([target]) => target.startsWith(path + '/'))
        .map(([target, bytes]) => this.entry(target.slice(path.length + 1), bytes.length));
    this.emit({ type: 'fileEvent', action: 'directory', id: 0, path, entries });
  }
  close() {
    if (this.isFile) filesClosed = true;
    else desktopClosed = true;
    this.readyState = 3;
    this.onclose?.();
  }
}

async function until<T>(get: () => T | null | undefined | false, reason: string): Promise<T> {
  for (let i = 0; i < 150; i++) {
    const result = get();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(reason);
}
const byId = <T extends HTMLElement = HTMLButtonElement>(id: string) => document.querySelector<T>('[data-testid="' + id + '"]');
const actionDelay = (window as Window & { fileTestDelay?: number }).fileTestDelay;
const menuActions = new Set(['device-menu-btn', 'password-confirm-connect', 'screen-unlock', 'connect',
  'mobile-dock-expand', 'toolbar-files', 'dock-files']);
const click = async (id: string) => {
  // The panel restoration check must run immediately after clicking unlock.
  if (actionDelay && menuActions.has(id)) await new Promise(resolve => setTimeout(resolve, actionDelay));
  (await until(() => byId(id), id)).click();
};

const stageFile = new File(['stage'], 'stage.pdf', { type: 'application/pdf' });
const panelFile = new File(['panel'], 'panel.txt', { type: 'text/plain' });
async function checkIgnoredFilePaste(target: HTMLElement, file: File, text?: string) {
  const before = uploadAttempts;
  const session = lastFileSeq;
  const wasOpen = byId<HTMLDialogElement>('file-transfer-panel')?.open;
  const clipboardData = new DataTransfer();
  if (text) clipboardData.setData('text/plain', text);
  clipboardData.items.add(file);
  const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData });
  if (!target.dispatchEvent(event)) throw new Error('File paste was intercepted: ' + file.name);
  await new Promise(requestAnimationFrame);
  if (uploadAttempts !== before || lastFileSeq !== session || byId('file-upload-queue') ||
      byId<HTMLDialogElement>('file-transfer-panel')?.open !== wasOpen) {
    throw new Error('File paste opened a transfer or queued an upload: ' + file.name);
  }
}

function dropFile(target: HTMLElement, file: File) {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer });
  if (target.dispatchEvent(event)) throw new Error('Unhandled file drop: ' + file.name);
}

async function checkDroppedUpload(target: HTMLElement, file: File) {
  const before = uploadAttempts;
  dropFile(target, file);
  await until(() => {
    const panel = byId<HTMLDialogElement>('file-transfer-panel');
    const error = panel?.querySelector('[role=alert]');
    if (error) throw new Error(file.name + ': ' + error.textContent);
    return panel?.open && /^(Uploaded|上传完成)$/.test(panel.querySelector('.file-status-pill')?.textContent ?? '') &&
      Array.from(panel.querySelectorAll('.file-entry-name')).some(row => row.textContent === file.name);
  }, 'Remote directory did not confirm the dropped file: ' + file.name);
  const received = uploaded.get('/home/test/' + file.name);
  if (uploadAttempts !== before + 1 || !received || Buffer.compare(Buffer.from(await file.arrayBuffer()), received)) {
    throw new Error('Incorrect upload count, destination or contents for ' + file.name);
  }
}

function checkTarget() {
  const button = document.querySelector<HTMLButtonElement>('.file-peer-toggle')!;
  const title = button.getBoundingClientRect();
  const actions = byId('file-transfer-search') ?? byId('file-transfer-close')!;
  if (!title.width || !title.height || button.textContent?.includes(hostname) || button.textContent?.includes('123 456 789') ||
      title.right > actions.getBoundingClientRect().left) throw new Error('The file header must leave room for its actions');
  button.focus();
  button.click();
  const details = document.querySelector<HTMLElement>('.file-peer-details:popover-open')!;
  if (details.getBoundingClientRect().top < title.bottom) throw new Error('The remote ID overlaps the file title');
  if (!details?.textContent?.includes('123 456 789') || details.textContent.includes(hostname) ||
      details.textContent.includes('localhost') || details.textContent.includes('/home/test') || details.scrollWidth > details.clientWidth) {
    throw new Error('The file target should show just the remote ID');
  }
  button.click();
  if (details.matches(':popover-open') || document.activeElement !== button) throw new Error('Inspecting the remote device lost focus');
}

async function checkLargeDirectory() {
  const input = byId<HTMLInputElement>('file-transfer-search')!;
  const firstRow = () => document.querySelector('.file-transfer-list .file-entry-name')?.textContent;
  const count = document.querySelectorAll('.file-transfer-list li').length;
  if (!count || count > 100 || firstRow() !== 'subfolder') throw new Error('Large directory was not paged after sorting');
  const next = document.querySelector<HTMLButtonElement>('.file-pagination button:last-child')!;
  const pageStart = 'team-' + count;
  next.focus();
  next.click();
  await until(() => firstRow() === pageStart, 'Missing second page');
  if (document.activeElement !== next) throw new Error('Paging lost keyboard focus');
  const list = () => document.querySelector<HTMLElement>('.file-transfer-list')!;
  list().scrollTop = 240;
  for (const useBreadcrumb of [false, true]) {
    const target = list().querySelectorAll<HTMLButtonElement>('.file-entry-folder')[6];
    const targetName = target.querySelector('.file-entry-name')!.textContent;
    target.focus({ preventScroll: true });
    target.click();
    await until(() => firstRow() === 'inside', 'Missing nonempty child folder');
    if (useBreadcrumb) {
      list().querySelector<HTMLButtonElement>('.file-entry-folder')!.click();
      await until(() => firstRow() === name, 'Missing nested file');
      const crumbs = Array.from(document.querySelectorAll<HTMLButtonElement>('.file-crumb'));
      crumbs.find(button => button.textContent === 'test')!.click();
    } else await click('file-transfer-up');
    await until(() => firstRow() === pageStart, 'Returning from a child folder lost the original page');
    if (list().scrollTop !== 240 || document.activeElement?.querySelector('.file-entry-name')?.textContent !== targetName) {
      throw new Error('Returning to a parent folder lost its scroll position or keyboard focus');
    }
  }
  const filter = (query: string) => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  filter('report-');
  await until(() => firstRow() === 'report-1.txt', 'Missing first page of matching files');
  for (const [edge, index] of [['last', count + 1], ['first', 1]] as const) {
    const button = list().querySelector<HTMLButtonElement>(`.file-pagination button:${edge}-child`)!;
    button.focus();
    list().scrollTop = 240;
    button.click();
    await until(() => firstRow() === 'report-' + index + '.txt', 'Missing page of matching files');
    if (list().scrollTop !== 0 || document.activeElement !== button) throw new Error('Search paging lost the top or focus');
  }
  filter('report-1999');
  await until(() => firstRow() === 'report-1999.txt', 'Search missed a file on the final page');
  await checkIgnoredFilePaste(input, panelFile, 'report-1999');
  const clear = document.querySelector<HTMLButtonElement>('.file-search-clear')!;
  clear.focus();
  clear.click();
  await until(() => firstRow() === pageStart, 'Clearing search did not restore the original page');
  if (document.activeElement !== input || list().scrollTop !== 240 || document.querySelectorAll('.file-transfer-list li').length !== count) {
    throw new Error('Clearing search lost focus, scroll position, or pagination');
  }
  filter('CAFÉ');
  await until(() => firstRow() === 'café.txt'.normalize('NFD'), 'Search missed or renamed a decomposed file name');
  filter('subfolder');
  const folder = await until(() => !document.querySelector('.file-pagination') &&
    document.querySelector<HTMLButtonElement>('.file-entry-folder'), 'Directory search failed');
  folder.click();
  await until(() => firstRow() === name && !input.value, 'Folder retained a stale filter');
  await click('file-transfer-up');
  await until(() => firstRow() === 'subfolder', 'Returning to the large folder lost the first page');
}

async function reconnectFiles() {
  fileConnection!.close();
  const retry = await until(() => document.querySelector<HTMLButtonElement>('.file-transfer-error button'), 'Missing file reconnect action');
  retry.click();
  await until(() => document.querySelector('.file-approval-pending'), 'Missing retried approval');
}

async function checkFileReconnectPassword() {
  await until(() => defaultVault.getPasswordKeys().size === 1, 'Initial file login did not remember its password');
  await defaultVault.clearPasswords(defaultVault.getUnlockedProfile()!);
  await reconnectFiles();
  approveFileLogin!();
  await until(() => byId('file-transfer-upload')?.disabled === false, 'File reconnect failed');
  // Queue behind any pending vault writes from the successful reconnect.
  await defaultVault.saveProfile(defaultVault.getUnlockedProfile()!);
  if (defaultVault.getPasswordKeys().size) throw new Error('File reconnect restored a cleared password');
}

async function interruptDownload() {
  const download = await until(() => document.querySelector<HTMLButtonElement>('.file-entry-download:not(:disabled)'), 'Missing download');
  download.click();
  await until(() => byId('file-transfer-pause')?.disabled === false, 'Download did not start');
  await click('file-transfer-pause');
  await until(() => byId('file-transfer-resume')?.disabled === false, 'Could not pause download');
  await click('file-transfer-resume');
  await until(() => resumeLogins && byId('file-transfer-resume')?.disabled === false, 'Expected a rejected file login');
  await click('file-transfer-resume');
  return until(() => byId<HTMLInputElement>('file-resume-credential'), 'Missing file credential prompt');
}

async function checkGatewayResume() {
  uploaded.set('/home/test/' + name, data);
  approveFileLogin!();
  const credential = await interruptDownload();
  const submit = async (input: HTMLInputElement, token: string) => {
    const index = gatewayLogins.length;
    input.value = token;
    await click('file-resume-submit');
    const request = await until(() => gatewayLogins[index], 'No gateway login submitted');
    await until(() => byId('file-resume-submit')?.disabled && input.readOnly, 'Missing login busy state');
    await click('file-resume-submit');
    if (request.token !== token || gatewayLogins.length !== index + 1 || !input.isConnected ||
        document.querySelector('progress')?.value !== 131072 || resumeLogins !== 1) {
      throw new Error('Gateway login duplicated, lost the checkpoint or prematurely retried the socket');
    }
    return request;
  };
  const first = await submit(credential, 'cancelled-token');
  if (resumeGateway === 'cancel') {
    byId('file-resume-credentials')!.querySelector<HTMLButtonElement>('footer button[type=button]')!.click();
  } else {
    const oldValue = localStorage.getItem(VAULT_STORAGE_KEY);
    const newValue = oldValue + ' ';
    localStorage.setItem(VAULT_STORAGE_KEY, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key: VAULT_STORAGE_KEY, oldValue, newValue }));
  }
  await until(() => first.signal?.aborted && !credential.isConnected, 'Leaving the prompt did not abort the gateway login');
  first.finish(); // A delayed success must not authenticate the browser or resume the download.
  if (resumeGateway === 'retry') {
    const unlock = await until(() => byId<HTMLInputElement>('screen-lock-password'), 'Missing screen lock during login');
    unlock.value = 'fixture-master-pass';
    await click('screen-unlock');
    const input = await until(() => byId<HTMLInputElement>('file-resume-credential'), 'Missing token prompt after unlock');
    if (input.value) throw new Error('Unlock exposed the previous token');
    for (const [token, message] of [
      ['invalid-token', /gateway token|网关访问令牌/i],
      ['unreachable', /cannot reach the gateway|无法连接到网关/i],
    ] as const) {
      const request = await submit(input, token);
      request.finish();
      await until(() => message.test(byId('file-resume-credentials')?.querySelector('[role=alert]')?.textContent ?? '') &&
        byId('file-resume-submit')?.disabled === false, 'Missing actionable token error for ' + token);
      if (!input.isConnected || document.activeElement !== input) throw new Error('Failed login replaced the token prompt or lost focus');
    }
    const valid = await submit(input, 'valid-token');
    valid.finish();
    await until(() => document.querySelector('.file-approval-pending'), 'Corrected login did not retry the file connection');
    approveFileLogin!();
    const finish = await until(() => finishResume, 'Missing resumed download');
    if (resumeLogins !== 2 || document.querySelector('progress')?.value !== 131072) throw new Error('Incorrect resume checkpoint');
    finish();
    const saved = await until(() => byId<HTMLAnchorElement>('file-transfer-save'), 'Download did not finish after gateway login');
    if (!created || Buffer.compare(Buffer.from(await created.arrayBuffer()), data)) throw new Error('Resumed download bytes differed');
    const url = saved.href;
    fileConnection!.close();
    const reconnect = await until(() => document.querySelector<HTMLButtonElement>('.file-transfer-help button'), 'Missing reconnect after download');
    reconnect.click();
    await until(() => document.querySelector('.file-approval-pending'), 'Missing file approval after download');
    fileConnection!.emit({ type: 'error', stage: 'login', code: 'PASSWORD_INVALID', detail: 'Wrong password' });
    const retry = await until(() => document.querySelector<HTMLButtonElement>('.file-transfer-error button'), 'Missing password retry after download');
    retry.click();
    const draft = await until(() => byId<HTMLInputElement>('file-resume-credential'), 'Missing password after reconnect');
    draft.value = 'cancelled-password';
    byId('file-resume-credentials')!.querySelector<HTMLButtonElement>('footer button[type=button]')!.click();
    await until(() => !draft.isConnected, 'Could not cancel password correction');
    if (!saved.isConnected || saved.href !== url) throw new Error('Cancelling discarded the local download');
    retry.click();
    const password = await until(() => byId<HTMLInputElement>('file-resume-credential'), 'Missing in-panel password prompt');
    if (password.value) throw new Error('Cancelling retained the password draft');
    password.value = 'updated-password';
    await click('file-resume-submit');
    await until(() => document.querySelector('.file-approval-pending'), 'Missing approval after correcting password');
    approveFileLogin!();
    await until(() => byId('file-transfer-upload')?.disabled === false, 'File login failed after password correction');
    if (!saved.isConnected || saved.href !== url || !saved.classList.contains('primary') || byId('password')) {
      throw new Error('Correcting credentials replaced the unsaved local file');
    }
  }
  await click('file-transfer-close');
  await click('confirm-action-submit');
  await until(() => !byId('file-transfer-panel'), 'Could not close the file panel');
  await click('mobile-open-settings');
  await click('settings-tab-network');
  const expected = resumeGateway === 'cancel' ? 'settings-gateway-token-edit' : 'settings-gateway-logout';
  await until(() => byId(expected), 'Network settings did not reflect the file gateway session');
}

// Continue as soon as the restored dialog opens. Polling can skip the gap between
// the dialog's layout effect and installation of a passive idle listener.
async function waitForRestoredFilePanel() {
  const isOpen = () => byId<HTMLDialogElement>('file-transfer-panel')?.open;
  if (isOpen()) return;
  await new Promise<void>((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (!isOpen()) return;
      observer.disconnect();
      clearTimeout(timeout);
      resolve();
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(new Error('Unlock did not restore file controls'));
    }, 3750);
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ['open'] });
  });
}

async function checkFileScreenLock() {
  const clock = Date.now;
  let elapsed = 0;
  Date.now = () => clock() + elapsed;
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  const idle = () => {
    elapsed += 16 * 60_000;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const checkLocked = async (stage: string) => {
    const input = await until(() => byId<HTMLInputElement>('screen-lock-password'), `Screen did not lock ${stage}`);
    if (document.activeElement !== input) throw new Error('Lock password did not receive focus');
    if (document.querySelector('dialog[open]') || byId('file-transfer-panel')) throw new Error('File controls leaked over the lock');
    if (!interruptedJob && filesClosed) throw new Error('Locking closed an active file connection');
    return input;
  };
  const unlock = async (stage: string) => {
    const input = await checkLocked(stage);
    input.value = 'fixture-master-pass';
    await click('screen-unlock');
    await waitForRestoredFilePanel();
  };
  idle();
  if (defaultVault.getStatus() !== 'unlocked') throw new Error('File approval should suspend idle locking');
  approveFileLogin!();
  await until(() => byId('file-transfer-upload')?.disabled === false, 'File approval failed');
  await checkFileReconnectPassword();
  idle();
  await unlock('after file reconnect');

  await reconnectFiles();
  fileConnection!.emit({ type: 'error', code: 'PASSWORD_INVALID', stage: 'login', detail: 'Wrong password' });
  await until(() => byId('password'), 'File reconnect did not reopen the password prompt after unlock');
  if (byId<HTMLInputElement>('remember-password')?.checked) await click('remember-password');
  await click('password-confirm-connect');
  await until(() => document.querySelector('.file-approval-pending'), 'Missing approval after correcting password');
  approveFileLogin!();
  await until(() => byId('file-transfer-upload')?.disabled === false, 'File login failed after unlock');
  const seq = lastFileSeq;

  const picker = byId<HTMLInputElement>('file-transfer-picker')!;
  const local = new DataTransfer();
  local.items.add(new File([data], name));
  picker.files = local.files;
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  const finish = await until(() => byId('file-transfer-cancel') && acceptUpload, 'Upload did not start');
  idle();
  if (defaultVault.getStatus() !== 'unlocked') throw new Error('An active upload should suspend idle locking');

  await click('file-transfer-close');
  await until(() => byId('confirm-action-dialog'), 'Missing close confirmation');
  const otherTab = new VaultManager();
  const { profile } = await otherTab.unlock('fixture-master-pass');
  await otherTab.saveProfile(profile);
  window.dispatchEvent(new StorageEvent('storage', { key: VAULT_STORAGE_KEY, newValue: localStorage.getItem(VAULT_STORAGE_KEY) }));
  await checkLocked('after another tab updated the vault during upload');
  finish();
  await until(() => uploaded.has('/home/test/' + name), 'Lock interrupted the upload');
  await unlock('when the background upload finished');
  const download = () => document.querySelector<HTMLButtonElement>('.file-entry-download:not(:disabled)');
  await until(download, 'Completed upload missing after unlock');
  if (lastFileSeq !== seq || uploadAttempts !== 1 || byId('confirm-action-dialog')) {
    throw new Error('Unlock replayed a file login, upload or stale confirmation');
  }
  idle();
  await unlock('after unlocking a completed upload');

  const credential = await interruptDownload();
  credential.value = 'unsent password';
  idle();
  await unlock('while waiting for download credentials');
  if (byId<HTMLInputElement>('file-resume-credential')?.value !== '' || document.querySelector('progress')?.value !== 131072) {
    throw new Error('Unlock should restore the checkpoint with an empty credential prompt');
  }
  const oldValue = localStorage.getItem(VAULT_STORAGE_KEY);
  otherTab.destroy();
  window.dispatchEvent(new StorageEvent('storage', { key: VAULT_STORAGE_KEY, oldValue }));
  await until(() => byId('peer-id') && !byId('file-transfer-panel') && !byId('file-resume-credential'),
    'External reset should discard the file session and its pending prompt');
  Date.now = clock;
  Reflect.deleteProperty(document, 'visibilityState');
}

async function checkFilePanelFailure() {
  // The fixture harness links every stylesheet. Production leaves the panel's
  // stylesheet to Vite's dynamic import, so let that path load it here too.
  document.head.querySelector('link[rel="stylesheet"][href*="/SessionFiles-"]')?.remove();
  await click('connect');
  await click('password-confirm-connect');
  await click('session-handle');
  const desktop = desktopConnection;
  await click('toolbar-files');
  const failureDialog = async () => {
    const failure = await until(() => byId('lazy-load-error'), 'Missing file panel load error');
    if (!desktop || desktopClosed || lastFileSeq) throw new Error('The failed panel affected existing connections');
    if (document.activeElement !== failure.querySelector('button')) throw new Error('File error did not take focus');
    return failure;
  };
  const reopen = async (failure: HTMLElement) => {
    // The JS failure case is dismissed with a real Escape key via CDP.
    if (result.filePanelFailure !== 'js') failure.querySelector('button')!.click();
    await until(() => !failure.isConnected, 'Could not close the load error');
    if (!document.activeElement?.matches('[data-testid=capture], [data-testid=canvas]') || focusLeaked) {
      throw new Error('File error leaked a key to the desktop or did not restore its focus');
    }
    if (!byId('toolbar-files')) await click('session-handle');
    await click('toolbar-files');
  };
  if (result.filePanelFailure === '*') await reopen(await failureDialog());
  if (result.filePanelFailure === 'css') {
    await failureDialog();
    const oldValue = localStorage.getItem(VAULT_STORAGE_KEY);
    const newValue = oldValue + ' ';
    localStorage.setItem(VAULT_STORAGE_KEY, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key: VAULT_STORAGE_KEY, oldValue, newValue }));
    const unlock = await until(() => byId<HTMLInputElement>('screen-lock-password'), 'Missing lock screen over the load error');
    if (document.activeElement !== unlock || byId('lazy-load-error')) throw new Error('File load error blocked unlocking');
    unlock.value = 'fixture-master-pass';
    await click('screen-unlock');
  }
  const failure = await failureDialog();
  result.reopenFilePanel = async () => {
    await reopen(failure);
    await until(() => byId('file-transfer-upload')?.disabled === false, 'Could not open files after recovery');
    const panel = byId<HTMLDialogElement>('file-transfer-panel')!;
    return panel.open && getComputedStyle(panel).display === 'flex' && !byId('lazy-load-error') &&
      desktopConnection === desktop && desktopLogins === 1 && !desktopClosed;
  };
}

async function run() {
  if (!Number.isInteger(actionDelay)) throw new Error('Missing file transfer action delay');
  Object.defineProperty(window, 'WebSocket', { value: Socket });
  const originalFetch = window.fetch;
  window.fetch = async (url, init) => {
    if (url === '/api/health') return Response.json({ authRequired: Boolean(resumeGateway), webRtcEnabled: false, supportsFileBinary: fileBinary });
    if (resumeGateway && url === '/api/auth/status') return Response.json({ authRequired: true, authenticated: true });
    if (resumeGateway && url === '/api/auth/login') {
      const { token } = JSON.parse(String(init?.body));
      await new Promise<void>(finish => gatewayLogins.push({ token, signal: init?.signal, finish }));
      if (token === 'unreachable') throw new TypeError('Network unavailable');
      if (token === 'invalid-token') return Response.json({ code: 'GATEWAY_TOKEN_INVALID', stage: 'admission', detail: '' }, { status: 401 });
      gatewayRenewed = token === 'valid-token';
      return Response.json({ authenticated: true });
    }
    return originalFetch(url, init);
  };
  await defaultVault.setup('fixture-master-pass', {
    ...EMPTY_VAULT_PROFILE,
    idServer: 'localhost',
    peerId: '123456789',
    devices: upsertRecentDevice([], {
      mode: 'id', peerId: '123456789', idServer: 'localhost', hostname: 'Fixture', platform: 'Linux',
    }, Date.now()),
  });
  const root = document.body.appendChild(document.createElement('div'));
  createRoot(root).render(<App />);
  if (result.filePanelFailure) return checkFilePanelFailure();
  const decoder = Object.getOwnPropertyDescriptor(window, 'VideoDecoder');
  Object.defineProperty(window, 'VideoDecoder', { value: undefined, configurable: true });
  await click('device-menu-btn');
  if (byId('connect-files')) throw new Error('The connection form still has a file transfer button');
  const filesEntry = await until(() => byId('device-menu-files'), 'Missing device menu files entry');
  filesEntry.focus();
  filesEntry.click();
  if (fileScreenLock) {
    const password = await until(() => byId<HTMLInputElement>('password'), 'Missing device password');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(password, 'example-secret');
    password.dispatchEvent(new Event('input', { bubbles: true }));
    await click('remember-password');
  }
  await click('password-confirm-connect');
  const approval = await until(() => document.querySelector<HTMLElement>('.file-approval-pending[role=status]'), 'Missing remote approval prompt');
  if (!approval.querySelector('strong')?.textContent || !approval.querySelector('span')?.textContent ||
      !byId('file-transfer-upload')?.disabled) throw new Error('File controls must wait for remote approval');
  checkTarget();
  if (resumeGateway) return checkGatewayResume();
  if (fileScreenLock) return checkFileScreenLock();
  approveFileLogin!();
  await until(() => byId('file-transfer-upload')?.disabled === false, 'Standalone file login needs a video decoder');
  checkTarget();
  await checkLargeDirectory();
  if (desktopLogins) throw new Error('Opening a file session also opened a desktop');
  await click('file-transfer-close');
  await until(() => filesClosed, 'Standalone session did not close');
  if (document.activeElement !== byId('device-menu-btn')) throw new Error('Focus did not return to the device menu button');
  filesClosed = false;
  if (decoder) Object.defineProperty(window, 'VideoDecoder', decoder);
  await click('connect');
  await click('password-confirm-connect');
  const mobile = matchMedia('(pointer: coarse)').matches;
  if (mobile) {
    await click('mobile-dock-expand');
    await click('dock-files');
  } else {
    await click('session-handle');
    await click('toolbar-files');
  }
  if (filePassword) {
    const retry = await until(() => document.querySelector<HTMLButtonElement>('.file-transfer-error button'), 'Missing file retry');
    retry.click();
    const credential = await until(() => byId<HTMLInputElement>('file-resume-credential'), 'Missing file login prompt');
    credential.value = filePassword;
    await click('file-resume-submit');
  }
  await until(() => byId('file-transfer-upload')?.disabled === false, 'Upload not available');
  const picker = byId<HTMLInputElement>('file-transfer-picker')!;
  picker.dispatchEvent(new Event('cancel', { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 0));
  if (!picker.isConnected) throw new Error('Dismissing the local file picker closed the remote file panel');
  const local = new DataTransfer();
  local.items.add(new File([data], name));
  const prefix = 'queued-' + 'project-'.repeat(10);
  local.items.add(new File(['a'], prefix + 'a.txt'));
  local.items.add(new File(['b'], prefix + 'b.txt'));
  picker.files = local.files;
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  let confirmUpload = await until(() => acceptUpload, 'Upload did not start');
  const queued = await until(() => byId('file-upload-queue'), 'Missing queued uploads');
  checkTarget();
  const currentSeq = lastFileSeq;
  const panel = byId<HTMLDialogElement>('file-transfer-panel')!;
  if (mobile) {
    const upload = byId('file-transfer-upload')!;
    if (!upload.querySelector('svg') || upload.textContent || !upload.getAttribute('aria-label')) {
      throw new Error('Mobile upload must be a labelled icon button');
    }
    if (panel.querySelectorAll('.file-header-actions button').length !== 1 || !byId('file-transfer-close')) {
      throw new Error('Only the close button should appear in mobile file header actions');
    }
    const dock = byId('mobile-dock')!;
    for (const button of dock.querySelectorAll('button')) {
      const rect = button.getBoundingClientRect();
      if (!button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) {
        throw new Error('File dialog blocked ' + button.dataset.testid);
      }
    }
    if (panel.querySelector('.file-transfer-list')!.clientHeight < 52) throw new Error('Upload queue hid the file list');
    await click('dock-files');
    await until(() => !panel.open && byId('dock-files'), 'Transfer did not minimize to the dock');
    await click('dock-files');
    await until(() => panel.open, 'Transfer did not reopen from the dock');
    await click('dock-display');
    await until(() => !panel.open && byId('session-menu')?.dataset.panel === 'display', 'Display did not replace transfer');
    await click('dock-files');
    await until(() => panel.open && !byId('session-menu'), 'Transfer did not replace display');
    if (lastFileSeq !== currentSeq || filesClosed || queued.querySelectorAll('li').length !== 2) {
      throw new Error('The mobile dock restarted the file session or lost its queue');
    }
  } else {
    await click('file-transfer-minimize');
    await until(() => !panel.open && byId('stage')?.dataset.remoteActive === 'true', 'Minimizing did not restore desktop control');
    if (!byId('toolbar-files')) await click('session-handle');
    const filesButton = await until(() => byId('toolbar-files'), 'Missing restore action');
    if (!(filesButton.getAttribute('aria-label') || filesButton.textContent)?.includes('0%')) throw new Error('Missing upload progress');
    filesButton.click();
    await until(() => panel.open, 'Minimized transfer did not reopen');
    if (lastFileSeq !== currentSeq || filesClosed || queued.querySelectorAll('li').length !== 2) {
      throw new Error('Minimizing restarted the file session or lost its queue');
    }
  }
  const queuedName = queued.querySelector<HTMLButtonElement>('.file-compact-name')!;
  if (!queuedName.lastElementChild?.textContent?.endsWith('a.txt')) throw new Error('Missing name suffix');
  queuedName.click();
  const fullName = queued.querySelector<HTMLElement>('.file-name-details:popover-open');
  if (fullName?.textContent !== prefix + 'a.txt') throw new Error('Missing full queued file name');
  fullName.hidePopover();
  const boundsOf = (button: Element) => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return [x, y, width, height].map(Math.round).join(',');
  };
  const uploadCancel = boundsOf(byId('file-transfer-cancel')!);
  const checkFailure = async (retryId: string) => {
    const meter = panel.querySelector('progress')!;
    const before = boundsOf(meter);
    if (meter.clientWidth < panel.clientWidth - 32) throw new Error('Progress track was shortened');
    failTransfer();
    const retry = await until(() => byId(retryId), 'Missing mobile retry');
    const details = panel.querySelector<HTMLButtonElement>('.file-status-pill button')!;
    if (panel.querySelector('.file-transfer-error')) throw new Error('Duplicate failure message');
    details.click();
    const back = await until(() => panel.querySelector<HTMLButtonElement>('.file-mobile-details button'), 'Missing failure details');
    if (!back.parentElement?.textContent?.includes('Permission denied') || panel.scrollWidth > panel.clientWidth ||
        panel.scrollHeight > panel.clientHeight || boundsOf(meter) !== before ||
        boundsOf(byId('file-transfer-dismiss')!) !== uploadCancel) throw new Error('Failure details clipped or shifted controls');
    back.click();
    await until(() => !back.isConnected, 'Failure details did not close');
    retry.click();
    await until(() => byId('file-transfer-cancel'), 'Retry did not start');
  };
  const toggleQueue = byId('file-queue-toggle')!;
  const clearQueue = byId('file-queue-clear')!;
  for (const button of [clearQueue, byId('file-transfer-cancel')!]) {
    button.click();
    const dialog = await until(() => byId('confirm-action-dialog'), 'A batch operation needs confirmation');
    dialog.querySelector<HTMLButtonElement>('footer button')!.click();
    await until(() => !byId('confirm-action-dialog'), 'Could not back out of a batch operation');
    if (queued.querySelectorAll('li').length !== 2 || !byId('file-transfer-cancel')) throw new Error('Declining modified the queue');
  }
  if (mobile) {
    const actions = [toggleQueue, clearQueue, byId('file-transfer-cancel')!];
    const positions = actions.map(boundsOf);
    for (const expanded of [false, true]) {
      toggleQueue.click();
      await until(() => toggleQueue.getAttribute('aria-expanded') === String(expanded), 'Queue did not toggle');
      if (actions.some((button, i) => boundsOf(button) !== positions[i] || button.getBoundingClientRect().height < 44)) {
        throw new Error('Toggling the queue moved or clipped the upload controls');
      }
    }
  }
  const [first, second] = queued.querySelectorAll<HTMLButtonElement>('.file-queue-remove');
  if (mobile && first.getBoundingClientRect().height < 44) throw new Error('Queue action is too small for touch');
  first.focus();
  first.click();
  if (document.activeElement !== second) throw new Error('Removing a queued file lost the keyboard position');
  await until(() => queued.querySelectorAll('li').length === 1, 'Queued upload was not removed');
  clearQueue.focus();
  clearQueue.click();
  await until(() => !byId('file-upload-queue'), 'Queue did not clear');
  if (mobile && boundsOf(byId('file-transfer-cancel')!) !== uploadCancel) throw new Error('Queue moved upload cancellation');
  if (document.activeElement !== byId('file-transfer-upload')) throw new Error('Clearing the queue lost focus');
  if (mobile) {
    await checkFailure('file-transfer-retry-upload');
    confirmUpload = await until(() => acceptUpload !== confirmUpload && acceptUpload, 'Upload was not retried');
  }
  confirmUpload();
  const download = await until(() => document.querySelector<HTMLButtonElement>('.file-entry-download:not(:disabled)'), 'No uploaded file');
  holdDownload = true;
  download.focus();
  download.click();
  const cancel = await until(() => byId('file-transfer-cancel'), 'Missing cancel during download');
  if (!byId('file-transfer-pause')?.disabled) throw new Error('Pause available at zero bytes');
  const downloadControls = [boundsOf(byId('file-transfer-pause')!), boundsOf(cancel)];
  const meter = boundsOf(document.querySelector('progress')!);
  const status = () => document.querySelector<HTMLElement>('.file-status-pill');
  if (document.activeElement !== status()) throw new Error('Download focus must land on a non-destructive status');
  const heldEnter = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
  status()!.dispatchEvent(heldEnter);
  if (!heldEnter.defaultPrevented) throw new Error('Held Enter can retrigger file actions');
  // A browser can also drop focus to the body while controls are being replaced.
  status()!.blur();
  for (const key of ['Escape', 'x']) {
    for (const type of ['keydown', 'keyup']) {
      const event = new KeyboardEvent(type, { key, code: key === 'Escape' ? key : 'KeyX', bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      if ((type === 'keydown' && event.defaultPrevented) || focusLeaked) throw new Error('The desktop captured a key behind the file panel');
    }
  }
  cancel.focus();
  cancel.click();
  await until(() => !byId('file-transfer-cancel'), 'Cancel did not stop the test download');
  if (document.activeElement !== download) {
    throw new Error('Cancel did not restore the initiating download button. Focus: ' + document.activeElement?.outerHTML.slice(0, 180));
  }
  download.click();
  await until(() => document.activeElement === status() && continueDownload, 'Second download did not start');
  if (!mobile && !dropDesktop && !resumePassword) {
    const retry = /文件未加入上传队列，请稍后重试。|Files were not queued\. Try again later\./;
    const before = uploadAttempts;
    await checkIgnoredFilePaste(panel, panelFile);
    await click('file-transfer-minimize');
    await until(() => !panel.open && byId('stage')?.dataset.remoteActive === 'true', 'Download did not minimize');
    await checkIgnoredFilePaste(byId('capture')!, stageFile);
    dropFile(byId('canvas')!, stageFile);
    await until(() => retry.test(byId('session-tip')?.textContent ?? ''), 'Missing rejected drop tip on the desktop');
    if (panel.open || filesClosed || lastFileSeq !== currentSeq || !continueDownload || byId('file-upload-queue') || uploadAttempts !== before) {
      throw new Error('Rejected drop reopened the panel, queued files or interrupted the download');
    }
    if (!byId('toolbar-files')) await click('session-handle');
    await click('toolbar-files');
    await until(() => panel.open && byId('file-transfer-pause'), 'Could not restore the active download');
  }
  holdDownload = false;
  continueDownload!();
  if (!dropDesktop) {
    const checkButtons = () => {
      const controls = document.querySelectorAll('.file-transfer-actions button');
      if (controls.length !== 2) throw new Error('A download must show exactly one toggle and a cancel button');
      if (mobile && [...controls].some((button, i) => boundsOf(button) !== downloadControls[i])) {
        throw new Error('Download controls moved: ' + [...controls].map(boundsOf).join(' / '));
      }
      if (!download.isConnected || !download.disabled) throw new Error('Lost the read-only folder during transfer');
      for (const button of controls) {
        const rect = button.getBoundingClientRect();
        if (rect.left < 0 || rect.right > innerWidth || rect.bottom > innerHeight || (mobile && rect.height < 44)) {
          throw new Error('Clipped or undersized transfer control: ' + button.textContent);
        }
      }
    };
    await until(() => byId('file-transfer-pause')?.disabled === false, 'Missing pause control');
    const speed = await until(() => byId('file-download-speed'), 'Missing download speed');
    if (!speed.textContent?.includes('KiB/s') || speed.getBoundingClientRect().right > innerWidth) {
      throw new Error('Invalid or clipped download speed');
    }
    checkButtons();
    if (mobile) {
      await checkFailure('file-transfer-restart');
      await until(() => byId('file-transfer-pause')?.disabled === false, 'Download was not retried');
      checkButtons();
    }
    await click('file-transfer-pause');
    const resume = await until(() => !byId('file-transfer-resume')?.disabled && byId('file-transfer-resume'), 'Missing resume control');
    if (byId('file-download-speed')) throw new Error('Paused download still shows a speed');
    if (!picker.disabled || document.querySelector('progress')?.value !== 131072) throw new Error('Lost paused download');
    checkButtons();
    await click('file-transfer-close');
    const prompt = await until(() => byId('confirm-action-dialog'), 'Closing a paused download requires confirmation');
    prompt.querySelector<HTMLButtonElement>('footer button')!.click();
    await until(() => !byId('confirm-action-dialog'), 'Could not dismiss the prompt');
    const prevSeq = lastFileSeq;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    resume.focus();
    resume.click();
    await until(() => byId('file-transfer-retry'), 'Missing reconnect countdown');
    checkButtons();
    await until(() => lastFileSeq > prevSeq, 'Background file reconnect did not start');
    Reflect.deleteProperty(document, 'visibilityState');
    if (resumePassword) {
      const retry = await until(() => byId('file-transfer-resume'), 'Resume missing after the password rejection');
      retry.focus();
      retry.click();
      const credential = await until(() => byId<HTMLInputElement>('file-resume-credential'), 'Missing password retry');
      if (document.activeElement !== credential || document.querySelectorAll('[data-testid=file-resume-credentials]').length !== 1) {
        throw new Error('Expected a single focused password prompt');
      }
      result.filePromptReady = { status: 'passed' };
      await until(() => !credential.isConnected, 'Escape did not dismiss the password prompt');
      if (resumeLogins !== 1 || document.querySelector('progress')?.value !== 131072 || !byId('file-transfer-resume') ||
          byId('confirm-action-dialog') || !byId<HTMLDialogElement>('file-transfer-panel')?.open) {
        throw new Error('Dismissing the prompt retried the login or lost the checkpoint');
      }
      retry.focus();
      retry.click();
      await until(() => byId('file-resume-credential') === document.activeElement, 'Missing second password prompt');
      result.filePromptReady.reopened = true;
      await until(() => resumeLogins === 2, 'Submitting the password did not retry the download');
    }
    const finish = await until(() => finishResume &&
      /Verifying resume point|正在校验断点/.test(document.querySelector('.file-status-pill')?.textContent ?? '') &&
      finishResume, 'Missing checkpoint verification status');
    if (document.querySelector('progress')?.value !== 131072 || byId('file-download-speed')) {
      throw new Error('Incorrect progress during verification');
    }
    checkButtons();
    finish();
  }
  const link = await until(() => byId<HTMLAnchorElement>('file-transfer-save'), 'Missing download link');
  if (mobile && boundsOf(document.querySelector('progress')!) !== meter) throw new Error('Progress moved when saving');
  if (document.activeElement !== link) {
    throw new Error('The completed download did not focus Save. Focus: ' + document.activeElement?.outerHTML.slice(0, 180));
  }
  if (!link.classList.contains('primary') || byId('file-transfer-upload')?.classList.contains('primary')) {
    throw new Error('Save must be the primary action for a pending download');
  }
  if (link.download !== name || !created || Buffer.compare(Buffer.from(await created.arrayBuffer()), data)) throw new Error('Downloaded bytes or file name differed');
  link.focus();
  link.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', bubbles: true }));
  const bounds = byId('file-transfer-panel')!.getBoundingClientRect();
  if (bounds.left < -1 || bounds.right > innerWidth + 1 || bounds.bottom > innerHeight + 1) throw new Error('Panel extends beyond the viewport');
  const tryDiscard = { ...(mobile ? { dismiss: () => byId('file-transfer-dismiss')!.click() } : {}),
    close: () => byId('file-transfer-close')!.click(),
    download: () => document.querySelector<HTMLButtonElement>('.file-entry-download')!.click(), upload: () => {
    const next = new DataTransfer();
    next.items.add(new File(['next'], 'next.txt'));
    picker.files = next.files;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  }, drop: () => dropFile(panel, panelFile) };
  for (const [operation, action] of Object.entries(tryDiscard)) {
    action();
    const dialog = await until(() => byId<HTMLDialogElement>('confirm-action-dialog'), 'No unsaved download confirmation on ' + operation);
    const back = dialog.querySelector<HTMLButtonElement>('footer .primary');
    if (!dialog.textContent?.includes(name) || !back || document.activeElement !== back || filesClosed) {
      throw new Error('The unsaved download prompt did not identify the file and focus the safe action');
    }
    back.click();
    await until(() => document.activeElement === link && !byId('confirm-action-dialog'), 'Returning did not focus the save link');
    if (byId<HTMLAnchorElement>('file-transfer-save') !== link) throw new Error('Returning from the prompt lost the local download');
  }
  // Exercise the real link handler without writing a fixture into the machine's downloads directory.
  link.closest('dialog')!.parentElement!.addEventListener('click', event => event.preventDefault(), { once: true });
  const saveBounds = boundsOf(link);
  link.click();
  await until(() => !link.classList.contains('primary') && byId('file-transfer-upload')?.classList.contains('primary'),
    'Upload did not become the primary action after saving');
  if (!link.isConnected || link.download !== name) throw new Error('The download cannot be saved again');
  if (mobile && boundsOf(link) !== saveBounds) throw new Error('Saving moved the download action');
  await click('file-transfer-close');
  await until(() => filesClosed, 'File session did not close');
  if (!dropDesktop) {
    const focus = mobile ? '[data-session-toolbar-entry]' : '[data-testid=capture], [data-testid=canvas]';
    if (!document.activeElement?.matches(focus)) throw new Error('Closing files did not return focus to the desktop or touch toolbar');
    if (!resumePassword) {
      filesClosed = false;
      await checkIgnoredFilePaste(byId('capture')!, stageFile);
      await checkDroppedUpload(byId('canvas')!, stageFile);
      const reopened = byId('file-transfer-panel')!;
      await checkIgnoredFilePaste(reopened, panelFile);
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(panelFile);
      const drag = { bubbles: true, cancelable: true, dataTransfer };
      reopened.dispatchEvent(new DragEvent('dragover', drag));
      const overlay = await until(() => byId('file-drop-overlay'), 'Missing drop target after dragover');
      const header = reopened.querySelector('header')!;
      for (const relatedTarget of [header, null]) {
        header.dispatchEvent(new DragEvent('dragenter', drag));
        reopened.dispatchEvent(new DragEvent('dragleave', { ...drag, relatedTarget }));
        await new Promise(requestAnimationFrame);
        if (!overlay.isConnected) throw new Error('Moving into a child hid the drop target');
      }
      reopened.dispatchEvent(new DragEvent('dragleave', drag));
      await until(() => !overlay.isConnected, 'Leaving the panel did not clear the drop target');
      reopened.dispatchEvent(new DragEvent('dragover', drag));
      await until(() => byId('file-drop-overlay'), 'Missing drop target on re-entry');
      await checkDroppedUpload(reopened, panelFile);
      if (byId('file-drop-overlay')) throw new Error('Dropping a file did not clear the drop target');
      await click('file-transfer-close');
      await until(() => filesClosed, 'File session did not close after both uploads completed');
    }
  }
  if (desktopClosed !== dropDesktop || focusLeaked) throw new Error('File dialog affected the active desktop connection');
}
const result = window as Window & {
  filePanelFailure?: string;
  reopenFilePanel?: () => Promise<boolean>;
  fileResult?: { status: string; message?: string; desktopClosed?: boolean };
  filePromptReady?: { status: string; message?: string; reopened?: boolean };
};
run().then(() => { result.fileResult = { status: 'passed', desktopClosed }; }, error => {
  result.fileResult = { status: 'failed', message: String(error) };
  if (resumePassword) result.filePromptReady = result.fileResult;
});
