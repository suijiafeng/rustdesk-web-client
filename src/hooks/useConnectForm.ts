import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ErrorPayload } from '../../shared/errors';
import type { ServerSettings } from '../components/settings/IdServerModal';
import { formatPeerId, type SavedDevice } from '../lib/devices';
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
  host: string;
  port: string;
  password: string;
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
  onSelectDevice: (device: SavedDevice) => void;
  onConnect: (req?: ConnectRequest) => void;
  onDisconnect: () => void;
  onDismissError: () => void;
  openNetworkServerSetup: (continueConnection?: boolean) => void;
}

// Keep this hook in the shell so opening settings preserves the connection form state.
export function useConnectForm(props: ConnectFormProps) {
  const {
    mode,
    directIpEnabled,
    phase,
    host,
    port,
    password,
    peerId,
    idServer,
    relayServer,
    serverKey,
    forceRelay,
    gatewayToken,
    gatewayTokenNeedsInput,
    savedPasswords,
    onChangeField,
    onSelectDevice,
    onConnect,
    openNetworkServerSetup,
  } = props;
  const [helpHover, setHelpHover] = useState(false);
  const helpVisible = helpHover;

  const [routeError, setRouteError] = useState<'directWssInvalid' | 'directWssServerMismatch'>();
  const [heroInputError, setHeroInputError] = useState(false);
  const [heroErrorShake, setHeroErrorShake] = useState(false);
  const [rememberPassword, setRememberPassword] = useState(false);
  const [promptGatewayToken, setPromptGatewayToken] = useState('');
  const [passwordPromptOpen, setPasswordPromptOpen] = useState(false);
  const [fileCredentialError, setFileCredentialError] = useState<ErrorPayload>();
  const [pendingMode, setPendingMode] = useState<ConnectionMode>(mode);
  const pendingConnectionRef = useRef<ConnectRequest | null>(null);
  const submittedConnectionRef = useRef<ConnectRequest | null>(null);

  const peerInputRef = useRef<HTMLInputElement>(null);
  const hostInputRef = useRef<HTMLInputElement>(null);
  const helpAnchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!helpVisible) return;
    const handlePointerDown = (ev: PointerEvent) => {
      if (helpAnchorRef.current && !helpAnchorRef.current.contains(ev.target as Node)) {
        setHelpHover(false);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setHelpHover(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [helpVisible]);

  const isLive = phase === 'live';
  const isConnecting = phase === 'connecting';
  const activeMode: ConnectionMode = directIpEnabled ? mode : 'id';

  const formattedIdValue = useMemo(() => formatPeerId(peerId), [peerId]);

  const pendingConnection = pendingConnectionRef.current;
  const pendingHost = (pendingConnection?.host ?? host).trim();
  const pendingPort = (pendingConnection?.port ?? port).trim();
  const activeTargetLabel =
    pendingMode === 'id'
      ? formatPeerId(pendingConnection?.peerId ?? peerId)
      : `${pendingHost}${pendingPort && pendingPort !== '21118' ? `:${pendingPort}` : ''}`;

  const triggerHeroInputError = (reason?: typeof routeError) => {
    setRouteError(reason);
    setHeroInputError(true);
    setHeroErrorShake(false);
    window.requestAnimationFrame(() => setHeroErrorShake(true));
  };

  const addressFor = (target: ConnectRequest) => target.mode === 'direct' ? '' :
    wssForServer(props.directWssProfiles, { idServer: target.idServer || idServer, serverKey: target.serverKey ?? serverKey });
  const devicePasswordKey = (device: SavedDevice) => passwordKeyFor(device, props.directWssProfiles);
  const pendingDeviceKey = passwordKeyFor({
    mode: pendingMode,
    peerId: pendingConnection?.peerId ?? peerId,
    idServer: pendingConnection?.idServer ?? idServer,
    serverKey: pendingConnection?.serverKey ?? serverKey,
    host: pendingHost,
    port: pendingPort,
  }, props.directWssProfiles);

  const beginConnection = (request: ConnectRequest) => {
    const target = {
      ...request,
      mode: request.mode ?? activeMode,
      directWssUrl: addressFor({ ...request, mode: request.mode ?? activeMode }),
      peerId: request.peerId ?? peerId,
      idServer: request.idServer ?? idServer,
      relayServer: request.relayServer ?? relayServer,
      serverKey: request.serverKey ?? serverKey,
      forceRelay: request.forceRelay ?? forceRelay,
      host: request.host ?? host,
      port: request.port ?? port,
    };
    if (target.directWssUrl && !parseDirectWssEndpoints(target.directWssUrl)) {
      triggerHeroInputError('directWssInvalid');
      return;
    }
    pendingConnectionRef.current = target;
    setHeroInputError(false);
    setHeroErrorShake(false);
    setPendingMode(target.mode);
    const key = passwordKeyFor(target, props.directWssProfiles);
    const saved = getSavedPassword(savedPasswords, key);
    const passwordForTarget = target.password ?? saved;
    const shouldRemember = target.remember ?? Boolean(saved);
    onChangeField('password', passwordForTarget);
    if ((passwordForTarget || (props.inlineLogin && !target.fileTransfer)) && (!gatewayTokenNeedsInput || target.directWssUrl)) {
      setPasswordPromptOpen(false);
      const submitted = { ...target, password: passwordForTarget, remember: shouldRemember };
      submittedConnectionRef.current = submitted;
      onConnect(submitted);
      return;
    }
    setRememberPassword(shouldRemember);
    setPromptGatewayToken(gatewayToken);
    setPasswordPromptOpen(true);
  };

  useEffect(() => {
    const submitted = submittedConnectionRef.current;
    if (phase !== 'error' || !submitted || submitted.fileTransfer ||
        !['PASSWORD_INVALID', 'PASSWORD_REQUIRED'].includes(props.connectionError?.code ?? '')) return;
    if (props.inlineLogin) {
      submittedConnectionRef.current = null;
      return;
    }
    // Only a password rejection needs another password prompt. Network errors
    // must not force valid saved credentials through an extra confirmation.
    submittedConnectionRef.current = null;
    pendingConnectionRef.current = submitted;
    setPendingMode(submitted.mode ?? activeMode);
    onChangeField('password', '');
    setRememberPassword(submitted.remember === true);
    setPromptGatewayToken(gatewayToken);
    setPasswordPromptOpen(true);
  }, [phase, props.connectionError, props.inlineLogin]);

  const requestConnection = (request: ConnectRequest) => {
    if (isConnecting || isLive) return;
    setFileCredentialError(undefined);
    submittedConnectionRef.current = null;
    const requestedMode = request.mode ?? activeMode;
    if (requestedMode === 'id') {
      if (!(request.peerId ?? peerId).replace(/\s+/g, '')) {
        triggerHeroInputError();
        peerInputRef.current?.focus();
        return;
      }
      if (!(request.idServer ?? idServer).trim()) {
        pendingConnectionRef.current = request;
        setPendingMode(requestedMode);
        openNetworkServerSetup(true);
        return;
      }
    } else if (!(request.host ?? host).trim()) {
      triggerHeroInputError();
      hostInputRef.current?.focus();
      return;
    }
    beginConnection(request);
  };
  const retryFileCredentials = (failure: ErrorPayload) => {
    const submitted = submittedConnectionRef.current;
    if (!submitted?.fileTransfer) return;
    submittedConnectionRef.current = null;
    pendingConnectionRef.current = submitted;
    setPendingMode(submitted.mode ?? activeMode);
    setFileCredentialError(failure);
    if (failure.code !== 'GATEWAY_TOKEN_INVALID') {
      onChangeField('password', '');
      props.onClearSavedPassword(passwordKeyFor({ ...submitted, mode: submitted.mode ?? activeMode }, props.directWssProfiles));
    }
    setRememberPassword(Boolean(submitted.remember));
    setPromptGatewayToken(submitted.gatewayToken ?? gatewayToken);
    setPasswordPromptOpen(true);
  };
  const promptNeedsToken = !pendingConnection?.directWssUrl &&
    (gatewayTokenNeedsInput || fileCredentialError?.code === 'GATEWAY_TOKEN_INVALID');
  const retryConnection = () => requestConnection({ mode: activeMode, peerId, host, port });
  const handleHeroSubmit = (e: React.FormEvent, credentials?: Pick<ConnectRequest, 'password' | 'remember'>) => {
    e.preventDefault();
    requestConnection({ mode: activeMode, peerId, host, port, ...credentials });
  };
  const continueAfterServerSetup = (settings: ServerSettings) => {
    const request = pendingConnectionRef.current;
    if (request) beginConnection({ ...request, ...settings });
  };
  const cancelServerSetup = () => {
    pendingConnectionRef.current = null;
  };

  const handleDeviceRowTap = (device: SavedDevice) => {
    onSelectDevice(device);
    requestConnection({
      mode: device.mode, peerId: device.peerId, idServer: device.idServer || idServer,
      relayServer: device.relayServer ?? relayServer, serverKey: device.serverKey ?? serverKey,
      forceRelay: device.forceRelay ?? forceRelay, host: device.host, port: device.port || '21118',
    });
  };

  const handleDeviceFileTransfer = (device: SavedDevice) => {
    onSelectDevice(device);
    requestConnection({
      mode: device.mode, peerId: device.peerId, idServer: device.idServer || idServer,
      relayServer: device.relayServer ?? relayServer, serverKey: device.serverKey ?? serverKey,
      forceRelay: device.forceRelay ?? forceRelay, host: device.host, port: device.port || '21118',
      fileTransfer: true,
    });
  };

  const handleConfirmPasswordConnect = (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordPromptOpen(false);
    if (pendingConnection && pendingConnection.directWssUrl !== addressFor(pendingConnection)) {
      triggerHeroInputError('directWssServerMismatch');
      return;
    }
    const submitted = {
      ...pendingConnectionRef.current,
      mode: pendingMode,
      password,
      remember: rememberPassword,
      gatewayToken: promptNeedsToken ? promptGatewayToken : undefined,
    };
    submittedConnectionRef.current = submitted;
    onConnect(submitted);
  };

  const handleIdInputChange = (raw: string) => {
    setHeroInputError(false);
    const digitsOnly = raw.replace(/\s+/g, '');
    onChangeField('peerId', /^\d*$/.test(digitsOnly) ? digitsOnly : raw);
  };

  return {
    ...props,
    isLive,
    isConnecting,
    activeMode,
    formattedIdValue,
    helpAnchorRef,
    helpVisible,
    setHelpHover,
    heroInputError,
    heroErrorKey: routeError ?? (activeMode === 'id' ? 'errMissingPeerId' as const : 'errMissingHost' as const),
    devicePasswordKey,
    heroErrorShake,
    setHeroErrorShake,
    setHeroInputError,
    peerInputRef,
    hostInputRef,
    handleIdInputChange,
    handleHeroSubmit,
    retryFileCredentials,
    fileCredentialError,
    promptNeedsToken,
    retryConnection,
    continueAfterServerSetup,
    cancelServerSetup,
    setPromptGatewayToken,
    setPasswordPromptOpen,
    handleDeviceRowTap,
    handleDeviceFileTransfer,
    passwordPromptOpen,
    activeTargetLabel,
    rememberPassword,
    pendingDeviceKey,
    promptGatewayToken,
    setRememberPassword,
    handleConfirmPasswordConnect,
  };
}

export type ConnectFormModel = ReturnType<typeof useConnectForm>;
