import type React from 'react';
import { useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ErrorPayload } from '../../shared/errors';
import {
  deviceKeyFor, formatPeerId, formatPrimaryId, parseDirectAddress, type ConnectionTarget, type SavedDevice,
} from '../lib/devices';
import { passwordKeyFor, wssForServer, type WssProfiles } from '../lib/directWss/profiles';
import { parseDirectWssEndpoints } from '../lib/directWss/endpoints';
import type { SessionWarning } from '../lib/errors';
import type { GatewayLoginResult } from '../lib/gatewayAuth';
import type { Locale } from '../lib/i18n';
import type { VaultStatus } from '../lib/vault';
import { hasSavedPassword, type SavedPasswordKeys, type SavedPasswordMap } from '../lib/passwords';
import type { ConnectionField, ConnectionMode, ConnectionPhase, ConnectRequest } from '../types';
import type { AutoReconnectState } from './useAutoReconnect';

export interface ConnectFormProps {
  inlineLogin?: boolean;
  vaultStatus?: VaultStatus;
  requestRemember?: (onRemember: () => void) => void;
  locale: Locale;
  mode: ConnectionMode;
  directIpEnabled: boolean;
  phase: ConnectionPhase;
  liveTarget?: ConnectionTarget;
  onClose: () => void;
  host: string;
  port: string;
  peerId: string;
  idServer: string;
  relayServer: string;
  serverKey: string;
  forceRelay: boolean;
  gatewayTokenNeedsInput: boolean;
  onAuthenticateGateway?: (token: string, signal?: AbortSignal) => Promise<GatewayLoginResult>;
  directWssProfiles?: WssProfiles;
  detail: string;
  connectionError?: ErrorPayload;
  sessionWarning: SessionWarning | null;
  autoReconnect?: AutoReconnectState | null;
  onCancelAutoReconnect?: () => void;
  devices?: SavedDevice[];
  savedPasswordKeys: SavedPasswordKeys | SavedPasswordMap;
  resolveDevicePassword: (deviceKey: string) => Promise<string>;
  onChangeMode: (mode: ConnectionMode) => void;
  onChangeField: (field: ConnectionField, value: string) => void;
  onClearSavedPassword: (deviceKey: string, rejectedPassword?: string) => void;
  onConnect: (req?: ConnectRequest) => void;
  onSwitchBlockedByFiles?: () => void;
  onDisconnect: () => void;
  onDismissError: () => void;
  openNetworkServerSetup: (continueConnection?: boolean) => void;
}

type Target = ConnectRequest & ConnectionTarget;
type DeviceAction = 'select' | 'connect' | 'file';
type ServerChoice = {
  action: DeviceAction;
  options: Target[];
  currentKey: string;
};
type InputError = 'directWssInvalid' | 'directWssServerMismatch' | 'errInvalidPort' | 'errMissingHost' | 'errMissingPeerId';
type Login = {
  target: Target;
  password: string;
  remember: boolean;
  token: string;
  authenticating?: boolean;
  error?: ErrorPayload;
};

// Keep drafts in the shell so opening settings preserves the connection form.
export function useConnectForm(props: ConnectFormProps) {
  const { phase, savedPasswordKeys, resolveDevicePassword, directWssProfiles, connectionError, liveTarget } = props;
  const isLive = phase === 'live';
  const isConnecting = phase === 'connecting';
  const [draft, setDraft] = useState<Partial<ConnectionTarget>>({});
  const [attempt, setAttempt] = useState<ConnectionTarget>();
  const [serverChoice, setServerChoice] = useState<ServerChoice>();
  const [pendingSwitch, setSwitchTarget] = useState<Target>();
  const switchTarget = isLive ? pendingSwitch : undefined;
  const switchOpener = useRef<Element | null>(null);
  const [login, setLogin] = useState<Login>();
  const [submitted, setSubmitted] = useState<{ target: Target; password: string; previousError?: ErrorPayload }>();
  const setupTarget = useRef<Target | null>(null);
  const resolveAttempt = useRef(0);
  const gatewayLogin = useRef<AbortController | null>(null);
  const [inputError, setInputError] = useState<InputError>();
  const [heroErrorShake, setHeroErrorShake] = useState(false);
  const peerInputRef = useRef<HTMLInputElement>(null);
  const hostInputRef = useRef<HTMLInputElement>(null);
  const portInputRef = useRef<HTMLInputElement>(null);

  const cancelPendingLogin = () => {
    resolveAttempt.current++;
    gatewayLogin.current?.abort();
    gatewayLogin.current = null;
  };
  // Invalidate password lookups and abort the HTTP request as soon as the shell unmounts.
  useLayoutEffect(() => cancelPendingLogin, []);

  // A rejection belongs to the submitted target, even if the form has since changed.
  const rejected = !props.inlineLogin && phase === 'error' && submitted &&
    connectionError !== submitted.previousError &&
    (connectionError?.code === 'PASSWORD_INVALID' || connectionError?.code === 'PASSWORD_REQUIRED');
  const pendingLogin: Login | undefined = login ?? (rejected ? {
    target: submitted.target, password: '', remember: Boolean(submitted.target.remember),
    token: '', error: connectionError,
  } : undefined);
  const prompt = pendingLogin?.remember && props.vaultStatus !== 'unlocked'
    ? { ...pendingLogin, remember: false }
    : pendingLogin;
  const editPrompt = (patch: Partial<Login>) => {
    if (!prompt) return;
    setLogin({ ...prompt, ...patch });
  };
  const promptNeedsToken = !prompt?.target.directWssUrl &&
    (props.gatewayTokenNeedsInput || prompt?.error?.code === 'GATEWAY_TOKEN_INVALID');
  // A file login has its own target and must not replace the inline desktop password field.
  const pendingTarget = isConnecting || phase === 'error' ? attempt : undefined;
  const fields = prompt && !prompt.target.fileTransfer ? prompt.target : pendingTarget ?? draft;
  const activeMode = fields.mode ?? (props.directIpEnabled ? props.mode : 'id');
  const peerId = fields.peerId ?? props.peerId;
  const host = fields.host ?? props.host;
  const port = fields.port ?? props.port;
  const idServer = fields.idServer ?? props.idServer;
  const serverKey = fields.serverKey ?? props.serverKey;

  const clearError = () => setInputError(undefined);
  const changeTarget = () => {
    cancelPendingLogin();
    setLogin(undefined);
    setAttempt(undefined);
    setSubmitted(undefined);
    if (props.autoReconnect) props.onCancelAutoReconnect?.();
    if (phase === 'error') props.onDismissError();
  };
  const clearDraft = () => {
    changeTarget();
    setDraft({});
    clearError();
  };
  const releaseServerOverride = () => {
    if (!isLive && activeMode === 'id') {
      props.onChangeField('peerId', peerId);
      clearDraft();
    }
  };
  const triggerHeroInputError = (reason: InputError, field?: 'host' | 'port') => {
    setInputError(reason);
    setHeroErrorShake(false);
    const input = reason === 'errMissingHost' || field === 'host' ? hostInputRef : reason === 'errInvalidPort' ? portInputRef :
      reason === 'errMissingPeerId' ? peerInputRef : null;
    input?.current?.focus();
    window.requestAnimationFrame(() => {
      setHeroErrorShake(true);
      // An invalid history entry can switch the active fields during this render.
      if (input?.current && document.activeElement === document.body) input.current.focus();
    });
  };
  const onChangeField = (field: ConnectionField, value: string) => {
    if (isConnecting || prompt) return;
    changeTarget();
    if (field === 'port' || inputError !== 'errInvalidPort' || parseDirectAddress(host, port).errorField === 'host') clearError();
    if (isLive || fields.mode === 'direct') {
      setDraft({ mode: activeMode, peerId, host, port, [field]: value });
    } else {
      // Editing a suggested ID releases its server override.
      setDraft({});
      if (activeMode !== props.mode) props.onChangeMode(activeMode);
      props.onChangeField(field, value);
    }
  };
  const normalizeHost = (raw = host) => {
    if (activeMode !== 'direct' || isConnecting || prompt) return false;
    const address = parseDirectAddress(raw, port);
    if (address.error || address.host === raw) return false;
    changeTarget();
    clearError();
    if (isLive || fields.mode === 'direct') {
      setDraft({ mode: 'direct', ...address });
    } else {
      props.onChangeField('host', address.host);
      props.onChangeField('port', address.port);
    }
    return true;
  };
  const handleHostPaste = (event: React.ClipboardEvent<HTMLInputElement>) => {
    const { selectionStart, selectionEnd, value } = event.currentTarget;
    if (selectionStart === 0 && selectionEnd === value.length &&
        normalizeHost(event.clipboardData.getData('text/plain'))) event.preventDefault();
  };
  const onChangeMode = (mode: ConnectionMode) => {
    if (isConnecting || prompt || activeMode === mode) return;
    changeTarget();
    clearError();
    if (isLive) setDraft({ ...draft, mode });
    else {
      setDraft({});
      props.onChangeMode(mode);
    }
  };
  const addressFor = (target: Target) => target.mode === 'direct' ? '' : wssForServer(directWssProfiles, target);
  const devicePasswordKey = (device: ConnectionTarget) => passwordKeyFor(device, directWssProfiles);

  const submit = (request: Target) => {
    if (isConnecting) return;
    setLogin(undefined);
    if (request.directWssUrl !== addressFor(request)) {
      triggerHeroInputError('directWssServerMismatch');
      return;
    }
    const { password = '', gatewayToken: token, ...target } = request;
    setSubmitted(props.inlineLogin || request.fileTransfer ? undefined : {
      target: { ...target, gatewayToken: token }, password, previousError: connectionError,
    });
    if (!request.fileTransfer) {
      if (isLive) setDraft({});
      setAttempt(target);
    }
    if (isLive) props.onDisconnect();
    props.onConnect(request);
  };

  const beginConnection = (request: Target, retry?: 'password' | 'token') => {
    if (request.mode === 'id' && !request.idServer?.trim()) {
      setupTarget.current = request;
      props.openNetworkServerSetup(true);
      return;
    }
    const target = { ...request, directWssUrl: addressFor(request) };
    if (target.directWssUrl && !parseDirectWssEndpoints(target.directWssUrl)) {
      triggerHeroInputError('directWssInvalid');
      return;
    }
    const key = devicePasswordKey(target);
    const hasSaved = hasSavedPassword(savedPasswordKeys, key);
    if (retry === 'password') {
      setLogin({ target, password: '', remember: hasSaved, token: '' });
      return;
    }
    // The gateway rejected the session before checking the device password. Keep the
    // entered password only for the original device and route.
    if (retry === 'token' && submitted && submitted.target.directWssUrl === target.directWssUrl &&
        devicePasswordKey(submitted.target) === key) {
      setLogin({ target, password: submitted.password, remember: Boolean(submitted.target.remember),
        token: '', error: connectionError });
      return;
    }
    if (target.password === undefined && hasSaved) {
      // On-demand single-device password decryption right before connecting.
      const generation = ++resolveAttempt.current;
      void resolveDevicePassword(key).then(saved => {
        if (resolveAttempt.current !== generation) return;
        const remember = target.remember ?? Boolean(saved);
        // A failed lookup can mean the vault just locked. Never dial with an empty fallback.
        if (saved && (!props.gatewayTokenNeedsInput || target.directWssUrl)) {
          submit({ ...target, password: saved, remember });
          return;
        }
        setLogin({ target, password: saved, remember, token: '' });
      });
      return;
    }
    const password = target.password ?? '';
    const remember = target.remember ?? hasSaved;
    if ((password || (props.inlineLogin && !target.fileTransfer)) && (!props.gatewayTokenNeedsInput || target.directWssUrl)) {
      submit({ ...target, password, remember });
      return;
    }
    setLogin({ target, password, remember, token: '' });
  };

  const requestConnection = (request: Target, retry?: 'password' | 'token') => {
    if (isConnecting || prompt || switchTarget) return;
    if (props.autoReconnect) props.onCancelAutoReconnect?.();
    clearError();
    setSubmitted(undefined);
    if (request.mode === 'id') {
      if (!request.peerId?.trim()) return triggerHeroInputError('errMissingPeerId');
    } else {
      const address = parseDirectAddress(request.host, request.port);
      if (address.error) {
        if (activeMode !== 'direct' || request.host !== host || request.port !== port) {
          setDraft({ mode: 'direct', host: request.host, port: request.port });
        }
        return triggerHeroInputError(address.error, address.errorField);
      }
      request = { ...request, host: address.host, port: address.port };
    }
    if (isLive) {
      if (liveTarget && deviceKeyFor(liveTarget) === deviceKeyFor(request)) {
        props.onClose();
        return;
      }
      if (props.onSwitchBlockedByFiles) {
        props.onSwitchBlockedByFiles();
        return;
      }
      switchOpener.current = document.activeElement;
      setSwitchTarget(request);
      return;
    }
    beginConnection(request, retry);
  };
  const retryFileCredentials = (request: ConnectRequest, error: ErrorPayload) => {
    if (!request.fileTransfer || !request.mode) return;
    cancelPendingLogin();
    const target = { ...request, mode: request.mode };
    const invalidToken = error.code === 'GATEWAY_TOKEN_INVALID';
    if (!invalidToken) props.onClearSavedPassword(devicePasswordKey(target), request.password ?? '');
    setLogin({
      target, error, password: invalidToken ? request.password ?? '' : '',
      remember: Boolean(request.remember), token: '',
    });
  };
  const formTarget: Target = {
    mode: activeMode, peerId, host, port, idServer, serverKey,
    relayServer: fields.relayServer ?? props.relayServer, forceRelay: fields.forceRelay ?? props.forceRelay,
  };
  const continueAfterServerSetup = () => {
    const request = setupTarget.current;
    setupTarget.current = null;
    const { idServer, relayServer, serverKey, forceRelay } = props;
    if (request) beginConnection({ ...request, idServer, relayServer, serverKey, forceRelay });
  };
  const cancelServerSetup = () => {
    setupTarget.current = null;
  };
  const historyTarget = (device: SavedDevice): Target => ({
    mode: device.mode, peerId: device.peerId, idServer: device.idServer || props.idServer,
    relayServer: device.relayServer ?? props.relayServer, serverKey: device.serverKey ?? props.serverKey,
    forceRelay: device.forceRelay ?? props.forceRelay, host: device.host, port: device.port || '21118',
  });
  // A typed ID has no server identity. A named history entry does, unless its
  // visible label and ID are identical to another entry on a different server.
  const chooseServer = (target: Target, action: DeviceAction, selected?: SavedDevice) => {
    if (target.mode !== 'id' || !target.peerId?.trim()) return false;
    const id = target.peerId.replace(/\s/g, '');
    const label = (device: SavedDevice) => (device.alias || device.hostname || formatPrimaryId(device)).trim();
    const options = new Map<string, Target>();
    if (!selected) options.set(deviceKeyFor(target), target);
    for (const device of props.devices ?? []) {
      if (device.mode !== 'id' || device.peerId?.replace(/\s/g, '') !== id ||
          (selected && label(device) !== label(selected))) continue;
      const saved = historyTarget(device);
      const key = deviceKeyFor(saved);
      if (!options.has(key)) options.set(key, saved);
    }
    if (options.size < 2) return false;
    if (props.autoReconnect) props.onCancelAutoReconnect?.();
    const currentKey = deviceKeyFor({ ...target, idServer: props.idServer, serverKey: props.serverKey });
    setServerChoice({ action, options: [...options.values()], currentKey });
    return true;
  };
  const handleHeroSubmit = (e: React.FormEvent, credentials?: Pick<ConnectRequest, 'password' | 'remember'>) => {
    e.preventDefault();
    if (isConnecting || prompt || switchTarget || serverChoice) return;
    // On the inline form, switch the target first. Never forward a password
    // entered for the default server to a newly selected history server.
    if (fields.idServer === undefined && chooseServer(formTarget, props.inlineLogin ? 'select' : 'connect')) return;
    requestConnection({ ...formTarget, ...credentials });
  };
  const runDeviceAction = (target: Target, action: DeviceAction) => {
    if (action === 'select') {
      changeTarget();
      clearError();
      setDraft(target);
    } else {
      if (action === 'connect' && phase === 'error') changeTarget();
      requestConnection(action === 'file' ? { ...target, fileTransfer: true } : target);
    }
  };
  const activateDevice = (device: SavedDevice, action: DeviceAction) => {
    if (isConnecting || prompt || switchTarget || serverChoice) return;
    const target = historyTarget(device);
    if (!chooseServer(target, action, device)) runDeviceAction(target, action);
  };
  const handleConfirmPasswordConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt || prompt.authenticating || gatewayLogin.current) return;
    if (promptNeedsToken && props.onAuthenticateGateway) {
      const request = new AbortController();
      gatewayLogin.current = request;
      setLogin({ ...prompt, authenticating: true, error: undefined });
      let auth: GatewayLoginResult;
      try {
        auth = await props.onAuthenticateGateway(prompt.token, request.signal);
      } catch {
        auth = { ok: false, authenticated: false, error: { code: 'GATEWAY_UNAVAILABLE', stage: 'admission', detail: '' } };
      }
      // An already received response may settle after cancellation or a new login.
      if (gatewayLogin.current !== request) return;
      gatewayLogin.current = null;
      if (!auth.ok) {
        setLogin({ ...prompt, authenticating: false, error: auth.error });
        return;
      }
      submit({ ...prompt.target, password: prompt.password, remember: prompt.remember });
      return;
    }
    submit({
      ...prompt.target, password: prompt.password, remember: prompt.remember,
      gatewayToken: promptNeedsToken ? prompt.token : prompt.target.gatewayToken,
    });
  };
  const closePasswordPrompt = () => {
    cancelPendingLogin();
    setLogin(undefined);
    setSubmitted(undefined);
    if (isLive) setDraft({});
  };

  return {
    ...props,
    isLive, isConnecting: isConnecting || Boolean(prompt?.authenticating), activeMode, peerId, host, port, idServer, serverKey,
    directIpEnabled: props.directIpEnabled || activeMode === 'direct',
    clearDraft, releaseServerOverride,
    formattedIdValue: /^\d+$/.test(peerId) ? formatPeerId(peerId) : peerId,
    heroInputError: Boolean(inputError),
    heroErrorKey: inputError ?? 'errMissingPeerId' as const,
    portError: inputError === 'errInvalidPort' && parseDirectAddress(host, port).errorField === 'port',
    devicePasswordKey, heroErrorShake, setHeroErrorShake, clearError,
    peerInputRef, hostInputRef, portInputRef,
    onChangeMode, onChangeField, handleHostPaste,
    // Commit the split before the browser selects the port for replacement.
    normalizeHost: () => { if (host.includes(':') || host.includes('：')) flushSync(() => normalizeHost()); },
    handleIdInputChange: (raw: string) => {
      const digits = raw.replace(/\s+/g, '');
      onChangeField('peerId', /^\d*$/.test(digits) ? digits : raw);
    },
    handleHeroSubmit, retryFileCredentials, promptNeedsToken,
    resumeDesktop: (target: ConnectionTarget) => requestConnection(target),
    retryConnection: () => requestConnection(formTarget,
      connectionError?.code === 'GATEWAY_TOKEN_INVALID' ? 'token' :
      connectionError?.code === 'PASSWORD_REQUIRED' || connectionError?.code === 'PASSWORD_INVALID' ? 'password' : undefined),
    continueAfterServerSetup, cancelServerSetup,
    serverChoice, closeServerChoice: () => setServerChoice(undefined),
    selectServer: (target: Target) => {
      if (!serverChoice) return;
      setServerChoice(undefined);
      runDeviceAction(target, serverChoice.action);
    },
    onSelectDevice: (device: SavedDevice) => activateDevice(device, 'select'),
    onDisconnect: () => {
      clearDraft();
      props.onDisconnect();
    },
    onDismissError: () => {
      setSubmitted(undefined);
      props.onDismissError();
    },
    handleDeviceRowTap: (device: SavedDevice) => activateDevice(device, 'connect'),
    handleDeviceFileTransfer: (device: SavedDevice) => activateDevice(device, 'file'),
    switchTarget,
    switchOpener: isLive ? switchOpener.current : null,
    confirmSwitch: () => { if (isLive && switchTarget) beginConnection(switchTarget); },
    closeSwitch: () => { setSwitchTarget(undefined); setDraft({}); },
    prompt, editPrompt, closePasswordPrompt,
    passwordPromptOpen: Boolean(prompt),
    activeTargetLabel: prompt ? formatPrimaryId(prompt.target) : '',
    pendingDeviceKey: prompt ? devicePasswordKey(prompt.target) : '',
    handleConfirmPasswordConnect,
  };
}

export type ConnectFormModel = ReturnType<typeof useConnectForm>;
