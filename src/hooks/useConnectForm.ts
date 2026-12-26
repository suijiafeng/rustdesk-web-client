import type React from 'react';
import { useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { isValidDevicePassword, isValidGatewayToken, parsePeerId } from '../../shared/connectionInput';
import type { ErrorPayload } from '../../shared/errors';
import { parseConnectionTarget, type TargetError } from '../lib/connectionTarget';
import {
  deviceKeyFor, formatPeerId, formatPrimaryId, parseDirectAddress, type ConnectionTarget, type SavedDevice,
} from '../lib/devices';
import { passwordKeyFor, WSS_PROFILE_CONFLICT, wssForServer, type WssProfiles } from '../lib/directWss/profiles';
import { parseDirectWssEndpoints } from '../lib/directWss/endpoints';
import type { SessionWarning } from '../lib/errors';
import { supportsPersistentSession, type GatewayLoginOptions, type GatewayLoginResult } from '../lib/gatewayAuth';
import type { Locale } from '../lib/i18n';
import { isWebRtcOnly, isWebRtcPeerId, type WebRtcMode } from '../lib/webRtcMode';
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
  webRtcMode: WebRtcMode;
  gatewayTokenNeedsInput: boolean;
  persistentSessionDays?: number;
  onAuthenticateGateway?: (token: string, options?: GatewayLoginOptions) => Promise<GatewayLoginResult>;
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
  onPrepareConnection?: (target: Target) => void;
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
type InputError = TargetError | 'directWssServerMismatch' | 'directWssConflict' | 'errTurnPeerId' | 'errDirectPeerId';
type Login = {
  target: Target;
  password: string;
  remember: boolean;
  rememberSession?: boolean;
  token: string;
  authenticating?: boolean;
  requirePassword?: boolean;
  error?: ErrorPayload;
  inputError?: 'errDevicePasswordFormat' | 'errGatewayTokenFormat';
};

// Keep drafts in the shell so opening settings preserves the connection form.
export function useConnectForm(props: ConnectFormProps) {
  const { phase, savedPasswordKeys, resolveDevicePassword, directWssProfiles, connectionError, liveTarget } = props;
  const isLive = phase === 'live';
  const isConnecting = phase === 'connecting';
  const [draft, setDraft] = useState<Partial<ConnectionTarget>>({});
  const [credentialPending, setCredentialPending] = useState(false);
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

  const cancelPendingLogin = (unmount = false) => {
    resolveAttempt.current++;
    if (!unmount) setCredentialPending(false);
    gatewayLogin.current?.abort();
    gatewayLogin.current = null;
  };
  // Invalidate password lookups and abort the HTTP request as soon as the shell unmounts.
  useLayoutEffect(() => () => cancelPendingLogin(true), []);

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
  // Direct WSS only needs the gateway login when TURN credentials are mandatory.
  const usesGateway = (target: Target) => !target.directWssUrl ||
    (props.webRtcMode === 'turn' && !target.forceRelay);
  const promptNeedsToken = !!prompt && usesGateway(prompt.target) &&
    (props.gatewayTokenNeedsInput || prompt?.error?.code === 'GATEWAY_TOKEN_INVALID');
  const canPersistSession = supportsPersistentSession(props.persistentSessionDays);
  const rememberSession = canPersistSession && (prompt?.rememberSession ?? true);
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
      reason === 'errMissingPeerId' || reason === 'errInvalidPeerId' ||
      reason === 'errTurnPeerId' || reason === 'errDirectPeerId' ? peerInputRef : null;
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
    const target = { ...request, directWssUrl: addressFor(request) };
    if (target.directWssUrl && !parseDirectWssEndpoints(target.directWssUrl)) {
      triggerHeroInputError(target.directWssUrl === WSS_PROFILE_CONFLICT ? 'directWssConflict' : 'directWssInvalid');
      return;
    }
    // Overlap transport loading with credential entry or vault lookup.
    props.onPrepareConnection?.(target);
    const key = devicePasswordKey(target);
    const needsToken = props.gatewayTokenNeedsInput && usesGateway(target);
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
      const generation = resolveAttempt.current;
      setCredentialPending(true);
      void resolveDevicePassword(key).then(saved => {
        if (resolveAttempt.current !== generation) return;
        setCredentialPending(false);
        const remember = target.remember ?? Boolean(saved);
        if (!isValidDevicePassword(saved)) {
          setLogin({ target, password: '', remember, token: '', requirePassword: true, inputError: 'errDevicePasswordFormat' });
          return;
        }
        // A failed lookup can mean the vault just locked. Never dial with an empty fallback.
        if (saved && !needsToken) {
          submit({ ...target, password: saved, remember });
          return;
        }
        setLogin({ target, password: saved, remember, token: '' });
      });
      return;
    }
    const password = target.password ?? '';
    const remember = target.remember ?? hasSaved;
    if ((password || (props.inlineLogin && !target.fileTransfer)) && !needsToken) {
      submit({ ...target, password, remember });
      return;
    }
    setLogin({ target, password, remember, token: '' });
  };

  const requestConnection = (request: Target, retry?: 'password' | 'token') => {
    if (isConnecting || prompt || switchTarget) return;
    cancelPendingLogin();
    if (props.autoReconnect) props.onCancelAutoReconnect?.();
    clearError();
    setSubmitted(undefined);
    const target = parseConnectionTarget(request);
    if (target.error) {
      if (target.error === 'idServerRequired') {
        setupTarget.current = request;
        props.openNetworkServerSetup(true);
        return;
      }
      if (request.mode === 'direct' && (activeMode !== 'direct' || request.host !== host || request.port !== port)) {
        setDraft({ mode: 'direct', host: request.host, port: request.port });
      } else if (request.mode === 'id' && (activeMode !== 'id' || request.peerId !== peerId)) {
        setDraft({ mode: 'id', peerId: request.peerId ?? '', idServer: request.idServer,
          relayServer: request.relayServer, serverKey: request.serverKey, forceRelay: request.forceRelay });
      }
      return triggerHeroInputError(target.error, target.errorField);
    }
    request = { ...request, ...target };
    if (target.mode === 'id' && isWebRtcOnly(props.webRtcMode)) {
      // A history entry's old relay flag must not override the selected WebRTC mode.
      request.forceRelay = props.forceRelay;
      if (!request.forceRelay && !isWebRtcPeerId(target.peerId)) {
        return triggerHeroInputError(props.webRtcMode === 'turn' ? 'errTurnPeerId' : 'errDirectPeerId');
      }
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
    if (request) requestConnection({ ...request, idServer, relayServer, serverKey, forceRelay });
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
    if (target.mode !== 'id') return false;
    const id = parsePeerId(target.peerId);
    if (!id) return false;
    const label = (device: SavedDevice) => (device.alias || device.hostname || formatPrimaryId(device)).trim();
    const options = new Map<string, Target>();
    if (!selected) options.set(deviceKeyFor(target), target);
    for (const device of props.devices ?? []) {
      if (device.mode !== 'id' || parsePeerId(device.peerId) !== id ||
          (selected && label(device) !== label(selected))) continue;
      const saved = historyTarget(device);
      const key = deviceKeyFor(saved);
      if (!options.has(key)) options.set(key, saved);
    }
    if (options.size < 2) return false;
    cancelPendingLogin();
    if (props.autoReconnect) props.onCancelAutoReconnect?.();
    const currentKey = deviceKeyFor({ ...target, idServer: props.idServer, serverKey: props.serverKey });
    setServerChoice({ action, options: [...options.values()], currentKey });
    return true;
  };
  const handleHeroSubmit = (e: React.FormEvent, credentials?: Pick<ConnectRequest, 'password' | 'remember'>) => {
    e.preventDefault();
    if (isConnecting || prompt || switchTarget || serverChoice) return;
    if (credentials?.password !== undefined && !isValidDevicePassword(credentials.password)) {
      cancelPendingLogin();
      setInputError('errDevicePasswordFormat');
      e.currentTarget.querySelector<HTMLInputElement>('input[name=devicePassword]')?.focus();
      return;
    }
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
    const form = e.currentTarget;
    if (!isValidDevicePassword(prompt.password)) {
      editPrompt({ inputError: 'errDevicePasswordFormat' });
      form.querySelector<HTMLInputElement>('input[name=devicePassword]')?.focus();
      return;
    }
    if (promptNeedsToken && !isValidGatewayToken(prompt.token)) {
      editPrompt({ inputError: 'errGatewayTokenFormat' });
      form.querySelector<HTMLInputElement>('input[name=gatewayToken]')?.focus();
      return;
    }
    if (promptNeedsToken && props.onAuthenticateGateway) {
      const request = new AbortController();
      gatewayLogin.current = request;
      setLogin({ ...prompt, authenticating: true, error: undefined });
      let auth: GatewayLoginResult;
      try {
        auth = await props.onAuthenticateGateway(prompt.token, {
          remember: rememberSession,
          signal: request.signal,
        });
      } catch {
        auth = { ok: false, authenticated: false, error: { code: 'GATEWAY_UNAVAILABLE', stage: 'admission', detail: '' } };
      }
      // An already received response may settle after cancellation or a new login.
      if (gatewayLogin.current !== request) return;
      gatewayLogin.current = null;
      if (!auth.ok) {
        setLogin({ ...prompt, authenticating: false, error: auth.error });
        if (auth.error?.code === 'GATEWAY_TOKEN_INVALID') {
          form.querySelector<HTMLInputElement>('input[name=gatewayToken]')?.focus();
        }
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
    heroInputError: Boolean(inputError && inputError !== 'errDevicePasswordFormat'),
    inlinePasswordError: inputError === 'errDevicePasswordFormat',
    heroErrorKey: inputError ?? 'errMissingPeerId' as const,
    portError: inputError === 'errInvalidPort' && parseDirectAddress(host, port).errorField === 'port',
    devicePasswordKey, heroErrorShake, setHeroErrorShake, clearError,
    peerInputRef, hostInputRef, portInputRef,
    onChangeMode, onChangeField, handleHostPaste,
    // Commit the split before the browser selects the port for replacement.
    normalizeHost: () => { if (host.includes(':') || host.includes('：')) flushSync(() => normalizeHost()); },
    handleIdInputChange: (raw: string) => {
      const id = parsePeerId(raw);
      onChangeField('peerId', id && /^\d+$/.test(id) ? id : raw);
    },
    handleHeroSubmit, retryFileCredentials, promptNeedsToken, canPersistSession, rememberSession,
    persistentSessionDays: props.persistentSessionDays,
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
    hasUnsavedDraft: credentialPending || Object.keys(draft).length > 0,
    activeTargetLabel: prompt ? formatPrimaryId(prompt.target) : '',
    pendingDeviceKey: prompt ? devicePasswordKey(prompt.target) : '',
    handleConfirmPasswordConnect,
  };
}

export type ConnectFormModel = ReturnType<typeof useConnectForm>;
