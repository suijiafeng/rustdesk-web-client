import { useId, useRef, useState } from 'react';
import { Server, X } from 'lucide-react';
import { t, type Locale } from '../../lib/i18n';
import { parseDirectWssEndpoints } from '../../lib/directWss/endpoints';
import { serverIdentity, WSS_PROFILE_CONFLICT, wssAddressesFor, wssForServer, type WssProfiles } from '../../lib/directWss/profiles';
import type { ServerSettings } from '../../types';
import { isValidKeyInput, isValidOptionalServerAddress } from '../../../shared/connectionInput';
import { sanitizeHostInput } from '../../../shared/serverAddress';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { SettingsHelp } from './SettingsHelp';

interface IdServerModalProps extends Omit<ServerSettings, 'directWssUrl'> {
  locale: Locale;
  connectionSetup?: boolean;
  directWssProfiles?: WssProfiles;
  onClose: () => void;
  onSave: (settings: ServerSettings) => void;
}

export function IdServerModal({
  locale,
  idServer,
  relayServer,
  serverKey,
  forceRelay,
  connectionSetup = false,
  directWssProfiles,
  onClose,
  onSave,
}: IdServerModalProps) {
  const [draft, setDraft] = useState({ idServer, relayServer, serverKey, forceRelay });
  // Editing the server or key must never carry a proxy over to another profile.
  const [wssDrafts, setWssDrafts] = useState<Record<string, string>>({});
  const profile = serverIdentity(draft);
  const hasServer = Boolean(draft.idServer.trim());
  const wssAddress = hasServer ? wssDrafts[profile] ?? wssForServer(directWssProfiles, draft) : '';
  const conflict = wssAddress === WSS_PROFILE_CONFLICT;
  const parsedWss = parseDirectWssEndpoints(wssAddress);
  const [submitted, setSubmitted] = useState(false);
  const [idTouched, setIdTouched] = useState(false);
  const [relayTouched, setRelayTouched] = useState(false);
  const [keyTouched, setKeyTouched] = useState(false);
  const idInput = useRef<HTMLInputElement>(null);
  const relayInput = useRef<HTMLInputElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const wssInput = useRef<HTMLInputElement>(null);
  const dialogId = useId();
  const dialogRef = useDialogFocus(onClose);
  const keyInvalid = !isValidKeyInput(draft.serverKey);
  const showKeyError = (submitted || keyTouched) && keyInvalid;
  const missingId = connectionSetup && !hasServer;
  const invalidId = missingId || !isValidOptionalServerAddress(draft.idServer);
  const showIdError = (submitted || idTouched) && invalidId;
  const invalidRelay = !isValidOptionalServerAddress(draft.relayServer);
  const showRelayError = (submitted || relayTouched) && invalidRelay;
  const invalidWss = Boolean(wssAddress) && !parsedWss;
  const showWssError = invalidWss && (submitted || wssDrafts[profile] === undefined);
  const wssPlaceholder = !hasServer ? 'directWssServerRequired'
    : keyInvalid ? 'directWssKeyInvalid' : 'directWssPlaceholder';
  const keyLabel = t(locale, 'serverPublicKey');
  const wssLabel = t(locale, 'directWssLabel');
  const hasChanges = draft.idServer !== idServer || draft.relayServer !== relayServer ||
    draft.serverKey !== serverKey || draft.forceRelay !== forceRelay ||
    Object.entries(wssDrafts).some(([key, address]) => {
      const saved = wssAddressesFor(directWssProfiles, key);
      return saved.length > 1 || address !== (saved[0] ?? '');
    });

  return (
    <div
      className="rd-password-scrim"
      data-input-scope="local"
      onClick={(e) => {
        if (e.target === e.currentTarget && !hasChanges) {
          onClose();
        }
      }}
    >
      <form
        ref={dialogRef}
        tabIndex={-1}
        className="rd-password-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${dialogId}-title`}
        data-testid="id-server-modal"
        data-input-scope="local"
        onSubmit={(e) => {
          e.preventDefault();
          setSubmitted(true);
          if (invalidId) {
            idInput.current?.focus();
            return;
          }
          if (invalidRelay) {
            relayInput.current?.focus();
            return;
          }
          if (keyInvalid) {
            keyInput.current?.focus();
            return;
          }
          if (invalidWss) {
            wssInput.current?.focus();
            return;
          }
          onSave({
            ...draft,
            idServer: sanitizeHostInput(draft.idServer),
            relayServer: sanitizeHostInput(draft.relayServer),
            serverKey: draft.serverKey.trim(),
            directWssUrl: parsedWss?.base ?? '',
          });
        }}
      >
        <div className="flex items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            <Server size={17} className="text-[var(--accent)]" />
            <h2 id={`${dialogId}-title`} className="text-base font-semibold text-[var(--ink)] m-0">
              {t(locale, connectionSetup ? 'settingsNeededTitle' : 'serverSettingsTitle')}
            </h2>
          </div>
          <button
            type="button"
            className="w-9 h-9 inline-flex items-center justify-center rounded-lg border-0 bg-transparent text-[var(--ink-soft)] hover:bg-[var(--rd-hover-bg)]"
            aria-label={t(locale, 'close')}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-xs font-medium text-[var(--ink-soft)]">
            <span>{t(locale, 'idServer')}</span>
            <input
              ref={idInput}
              type="text"
              className={`rd-input font-mono-tabular${showIdError ? ' has-error' : ''}`}
              data-testid="id-server"
              aria-invalid={showIdError || undefined}
              aria-describedby={showIdError ? `${dialogId}-server-error` : undefined}
              value={draft.idServer}
              autoFocus={connectionSetup || window.matchMedia('(pointer: fine)').matches}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              placeholder="hbbs.example.com:21116"
              onBlur={() => setIdTouched(true)}
              onChange={(e) => setDraft(previous => ({ ...previous, idServer: e.target.value }))}
            />
            {showIdError && <span id={`${dialogId}-server-error`} role="alert" className="rd-settings-description text-[var(--bad)]">
              {t(locale, missingId ? 'idServerRequired' : 'errInvalidIdServer')}
            </span>}
          </label>

          <label className="flex flex-col gap-1 text-xs font-medium text-[var(--ink-soft)]">
            <span>{t(locale, 'relayServer')}</span>
            <input
              ref={relayInput}
              type="text"
              className={`rd-input font-mono-tabular${showRelayError ? ' has-error' : ''}`}
              data-testid="relay-server"
              aria-invalid={showRelayError || undefined}
              aria-describedby={showRelayError ? `${dialogId}-relay-error` : undefined}
              value={draft.relayServer}
              autoComplete="off"
              spellCheck={false}
              placeholder={t(locale, 'optional')}
              autoCapitalize="none"
              onBlur={() => setRelayTouched(true)}
              onChange={(e) => setDraft(previous => ({ ...previous, relayServer: e.target.value }))}
            />
            {showRelayError && <span id={`${dialogId}-relay-error`} role="alert" className="rd-settings-description text-[var(--bad)]">
              {t(locale, 'errInvalidRelayServer')}
            </span>}
          </label>

          <div className="flex flex-col gap-1 text-xs font-medium text-[var(--ink-soft)]">
            <div className="rd-settings-help-label">
              <label htmlFor={`${dialogId}-key`}>{keyLabel}</label>
              <SettingsHelp
                locale={locale}
                label={keyLabel}
                description={t(locale, 'serverPublicKeyHint')}
                descriptionId={`${dialogId}-key-hint`}
                testId="server-key-help"
              />
            </div>
            <input
              ref={keyInput}
              id={`${dialogId}-key`}
              type="password"
              className={`rd-input font-mono-tabular${showKeyError ? ' has-error' : ''}`}
              data-testid="server-key"
              value={draft.serverKey}
              aria-invalid={showKeyError || undefined}
              aria-describedby={`${dialogId}-key-hint${showKeyError ? ` ${dialogId}-key-error` : ''}`}
              autoComplete="off"
              spellCheck={false}
              placeholder="id_ed25519.pub"
              onBlur={() => setKeyTouched(true)}
              onChange={(e) => setDraft(previous => ({ ...previous, serverKey: e.target.value }))}
            />
            {showKeyError && <span id={`${dialogId}-key-error`} role="alert" className="rd-settings-description text-[var(--bad)]">
              {t(locale, 'serverPublicKeyInvalid')}
            </span>}
          </div>

          <div className="flex flex-col gap-1 text-xs font-medium text-[var(--ink-soft)]">
            <div className="rd-settings-help-label">
              <label htmlFor={`${dialogId}-wss`}>{wssLabel}</label>
              <SettingsHelp
                locale={locale}
                label={wssLabel}
                description={t(locale, 'directWssHint')}
                descriptionId={`${dialogId}-wss-hint`}
              />
            </div>
            <input
              ref={wssInput}
              id={`${dialogId}-wss`}
              type="text"
              inputMode="url"
              className={`rd-input font-mono-tabular${showWssError ? ' has-error' : ''}`}
              data-testid="settings-direct-wss-input"
              value={conflict ? wssAddressesFor(directWssProfiles, profile).join(' ') : wssAddress}
              disabled={!hasServer || invalidId || keyInvalid}
              aria-invalid={showWssError || undefined}
              aria-describedby={`${dialogId}-wss-hint${showWssError ? ` ${dialogId}-wss-error` : ''}`}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={t(locale, wssPlaceholder)}
              onChange={e => {
                const address = e.currentTarget.value;
                setWssDrafts(previous => ({ ...previous, [profile]: address }));
              }}
            />
            {showWssError && <span id={`${dialogId}-wss-error`} role="alert" className="rd-settings-description text-[var(--bad)]">
              {t(locale, conflict ? 'directWssConflict' : 'directWssInvalid')}
            </span>}
          </div>

          <label className="settings-option-row">
            <span>{t(locale, 'forceRelay')}</span>
            <input
              type="checkbox"
              role="switch"
              className="ui-switch"
              data-testid="force-relay"
              checked={draft.forceRelay}
              onChange={(e) => setDraft(previous => ({ ...previous, forceRelay: e.target.checked }))}
            />
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 mt-4">
          <button
            type="button"
            className="rd-btn"
            style={{ minHeight: 42 }}
            onClick={onClose}
          >
            {t(locale, 'cancel')}
          </button>
          <button
            type="submit"
            className="rd-btn primary"
            style={{ minHeight: 42, minWidth: 88 }}
            data-testid="id-server-save"
          >
            {t(locale, connectionSetup ? 'saveAndContinue' : 'saveAction')}
          </button>
        </div>
      </form>
    </div>
  );
}
