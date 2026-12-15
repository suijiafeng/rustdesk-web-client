import type React from 'react';
import { useRef, useState } from 'react';
import type { ErrorPayload } from '../../shared/errors';
import {
  deviceKeyFor, formatPeerId, formatPrimaryId, parseDirectPort, type ConnectionTarget, type SavedDevice,
} from '../lib/devices';
import { passwordKeyFor, wssForServer, type WssProfiles } from '../lib/directWss/profiles';
import { parseDirectWssEndpoints } from '../lib/directWss/endpoints';
import type { SessionWarning } from '../lib/errors';
import type { Locale } from '../lib/i18n';
import { getSavedPassword, type SavedPasswordMap } from '../lib/passwords';
import type { ConnectionField, ConnectionMode, ConnectionPhase, ConnectRequest } from '../types';
import type { AutoReconnectState } from './useAutoReconnect';

export interface ConnectFormProps {
  inlineLogin?: boolean;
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
  gatewayToken: string;
  gatewayTokenNeedsInput: boolean;
  directWssProfiles?: WssProfiles;
  detail: string;
  connectionError?: ErrorPayload;
  sessionWarning: SessionWarning | null;
  autoReconnect?: AutoReconnectState | null;
  onCancelAutoReconnect?: () => void;
  devices?: SavedDevice[];
  savedPasswords: SavedPasswordMap;
  onChangeMode: (mode: ConnectionMode) => void;
  onChangeField: (field: ConnectionField, value: string) => void;
  onClearSavedPassword: (deviceKey: string) => void;
  onSelectDevice: (device: ConnectionTarget) => void;
  onConnect: (req?: ConnectRequest) => void;
  onSwitchBlockedByFiles?: () => void;
  onDisconnect: () => void;
  onDismissError: () => void;
  openNetworkServerSetup: (continueConnection?: boolean) => void;
}

type Target = ConnectRequest & ConnectionTarget;
type InputError = 'directWssInvalid' | 'directWssServerMismatch' | 'errInvalidPort' | 'errMissingHost' | 'errMissingPeerId';
type Login = {
  target: Target;
  password: string;
  remember: boolean;
  token: string;
  error?: ErrorPayload;
};

// Keep drafts in the shell so opening settings preserves the connection form.
export function useConnectForm(props: ConnectFormProps) {
  const { phase, savedPasswords, gatewayToken, directWssProfiles, connectionError, liveTarget } = props;
  const isLive = phase === 'live';
  const isConnecting = phase === 'connecting';
  const [draft, setDraft] = useState<Partial<ConnectionTarget>>({});
  const [pendingSwitch, setSwitchTarget] = useState<Target>();
  const switchTarget = isLive ? pendingSwitch : undefined;
  const switchOpener = useRef<Element | null>(null);
  const [login, setLogin] = useState<Login>();
  const [submitted, setSubmitted] = useState<{ target: Target; previousError?: ErrorPayload }>();
  const setupTarget = useRef<Target | null>(null);
  const [inputError, setInputError] = useState<InputError>();
  const [heroErrorShake, setHeroErrorShake] = useState(false);
  const peerInputRef = useRef<HTMLInputElement>(null);
  const hostInputRef = useRef<HTMLInputElement>(null);
  const portInputRef = useRef<HTMLInputElement>(null);

  // A rejection belongs to the submitted target, even if the form has since changed.
  const rejected = !props.inlineLogin && phase === 'error' && submitted &&
    connectionError !== submitted.previousError &&
    (connectionError?.code === 'PASSWORD_INVALID' || connectionError?.code === 'PASSWORD_REQUIRED');
  const prompt: Login | undefined = login ?? (rejected ? {
    target: submitted.target, password: '', remember: Boolean(submitted.target.remember),
    token: submitted.target.gatewayToken ?? gatewayToken, error: connectionError,
  } : undefined);
  const editPrompt = (patch: Partial<Login>) => {
    if (!prompt) return;
    setLogin({ ...prompt, ...patch });
  };
  const promptNeedsToken = !prompt?.target.directWssUrl &&
    (props.gatewayTokenNeedsInput || prompt?.error?.code === 'GATEWAY_TOKEN_INVALID');
  const fields = prompt?.target ?? draft;
  const activeMode = fields.mode ?? (props.directIpEnabled ? props.mode : 'id');
  const peerId = fields.peerId ?? props.peerId;
  const host = fields.host ?? props.host;
  const port = fields.port ?? props.port;
  const idServer = fields.idServer ?? props.idServer;
  const serverKey = fields.serverKey ?? props.serverKey;

  const clearError = () => setInputError(undefined);
  const clearDraft = () => {
    setDraft({});
    clearError();
  };
  const releaseServerOverride = () => {
    if (draft.mode === 'id' && !isLive) {
      props.onChangeField('peerId', peerId);
      clearDraft();
    }
  };
  const triggerHeroInputError = (reason: InputError) => {
    setInputError(reason);
    setHeroErrorShake(false);
    const input = reason === 'errInvalidPort' ? portInputRef : reason === 'errMissingHost' ? hostInputRef :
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
    if (field === 'port' || inputError !== 'errInvalidPort') clearError();
    if (isLive || draft.mode === 'direct') {
      setDraft({ ...draft, [field]: value });
    } else {
      // Editing a suggested ID releases its server override.
      setDraft({});
      props.onChangeField(field, value);
    }
  };
  const onChangeMode = (mode: ConnectionMode) => {
    if (isConnecting || prompt || activeMode === mode) return;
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
    const { password: _password, gatewayToken: token, ...target } = request;
    setSubmitted(props.inlineLogin || request.fileTransfer ? undefined : { target: { ...target, gatewayToken: token }, previousError: connectionError });
    setDraft({});
    // Selecting a row, editing a live target or opening a prompt must never switch servers.
    if (isLive) props.onDisconnect();
    props.onSelectDevice(target);
    props.onConnect(request);
  };

  const beginConnection = (request: Target) => {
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
    const saved = getSavedPassword(savedPasswords, devicePasswordKey(target));
    const password = target.password ?? saved;
    const remember = target.remember ?? Boolean(saved);
    if ((password || (props.inlineLogin && !target.fileTransfer)) && (!props.gatewayTokenNeedsInput || target.directWssUrl)) {
      submit({ ...target, password, remember });
      return;
    }
    setLogin({ target, password, remember, token: gatewayToken });
  };

  const requestConnection = (request: Target) => {
    if (isConnecting || prompt || switchTarget) return;
    clearError();
    setSubmitted(undefined);
    if (request.mode === 'id') {
      if (!request.peerId?.trim()) return triggerHeroInputError('errMissingPeerId');
    } else {
      const normalizedPort = parseDirectPort(request.port);
      if (!request.host?.trim() || normalizedPort === null) {
        if (activeMode !== 'direct' || request.host !== host || request.port !== port) {
          setDraft({ mode: 'direct', host: request.host, port: request.port });
        }
        return triggerHeroInputError(request.host?.trim() ? 'errInvalidPort' : 'errMissingHost');
      }
      request = { ...request, host: request.host.trim(), port: String(normalizedPort) };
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
    beginConnection(request);
  };
  const retryFileCredentials = (request: ConnectRequest, error: ErrorPayload) => {
    if (!request.fileTransfer || !request.mode) return;
    const target = { ...request, mode: request.mode };
    const invalidToken = error.code === 'GATEWAY_TOKEN_INVALID';
    if (!invalidToken) props.onClearSavedPassword(devicePasswordKey(target));
    setLogin({
      target, error, password: invalidToken ? request.password ?? '' : '',
      remember: Boolean(request.remember), token: request.gatewayToken ?? gatewayToken,
    });
  };
  const formTarget: Target = {
    mode: activeMode, peerId, host, port, idServer, serverKey,
    relayServer: fields.relayServer ?? props.relayServer, forceRelay: fields.forceRelay ?? props.forceRelay,
  };
  const handleHeroSubmit = (e: React.FormEvent, credentials?: Pick<ConnectRequest, 'password' | 'remember'>) => {
    e.preventDefault();
    requestConnection({ ...formTarget, ...credentials });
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
  const handleConfirmPasswordConnect = (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt) return;
    submit({
      ...prompt.target, password: prompt.password, remember: prompt.remember,
      gatewayToken: promptNeedsToken ? prompt.token : prompt.target.gatewayToken,
    });
  };
  const closePasswordPrompt = () => {
    setLogin(undefined);
    setSubmitted(undefined);
    if (isLive) setDraft({});
  };

  return {
    ...props,
    isLive, isConnecting, activeMode, peerId, host, port, idServer, serverKey,
    directIpEnabled: props.directIpEnabled || activeMode === 'direct',
    clearDraft, releaseServerOverride,
    formattedIdValue: formatPeerId(peerId),
    heroInputError: Boolean(inputError),
    heroErrorKey: inputError ?? 'errMissingPeerId' as const,
    portError: inputError === 'errInvalidPort',
    devicePasswordKey, heroErrorShake, setHeroErrorShake, clearError,
    peerInputRef, hostInputRef, portInputRef,
    onChangeMode, onChangeField,
    handleIdInputChange: (raw: string) => {
      const digits = raw.replace(/\s+/g, '');
      onChangeField('peerId', /^\d*$/.test(digits) ? digits : raw);
    },
    handleHeroSubmit, retryFileCredentials, promptNeedsToken,
    retryConnection: () => requestConnection(formTarget),
    continueAfterServerSetup, cancelServerSetup,
    onSelectDevice: (device: SavedDevice) => {
      if (!isConnecting) setDraft(historyTarget(device));
    },
    handleDeviceRowTap: (device: SavedDevice) => requestConnection(historyTarget(device)),
    handleDeviceFileTransfer: (device: SavedDevice) => requestConnection({ ...historyTarget(device), fileTransfer: true }),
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
