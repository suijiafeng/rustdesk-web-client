import { useConnectForm, type ConnectFormModel, type ConnectFormProps } from '../hooks/useConnectForm';
import { formatConnectionError } from '../lib/errors';
import { t } from '../lib/i18n';
import { hasSavedPassword } from '../lib/passwords';
import { PasswordModal } from './PasswordModal';

export { useConnectForm, type ConnectFormModel, type ConnectFormProps };

export function DirectPortInput({ model }: { model: ConnectFormModel }) {
  return (
    <input
      type="text"
      autoComplete="off"
      inputMode="numeric"
      pattern="[0-9]*"
      data-testid="port"
      ref={model.portInputRef}
      disabled={model.isConnecting}
      aria-invalid={model.portError || undefined}
      aria-describedby={model.portError ? 'rustdesk-hero-error' : undefined}
      className="rd-hero-input direct port-field font-mono-tabular"
      value={model.port}
      aria-label={t(model.locale, 'directPortLabel')}
      placeholder="21118"
      onFocus={event => event.currentTarget.select()}
      onBeforeInput={event => {
        if (event.data && /\D/.test(event.data)) event.preventDefault();
      }}
      onPaste={event => {
        // Reject the whole paste so a host, signed number or decimal cannot become a different port.
        if (/\D/.test(event.clipboardData.getData('text/plain'))) event.preventDefault();
      }}
      onChange={event => {
        const value = event.currentTarget.value;
        if (!/\D/.test(value)) model.onChangeField('port', value);
      }}
    />
  );
}

export function ConnectPasswordPrompt({
  model,
  desktopHome = false,
}: {
  model: ConnectFormModel;
  desktopHome?: boolean;
}) {
  const { locale, prompt, editPrompt, pendingDeviceKey, promptNeedsToken, canPersistSession, rememberSession, persistentSessionDays } = model;
  if (!prompt) return null;
  const error = prompt.error && formatConnectionError(locale, prompt.error);
  const field = prompt.inputError
    ? (prompt.inputError === 'errGatewayTokenFormat' ? 'token' : 'password')
    : prompt.error?.code === 'GATEWAY_TOKEN_INVALID' ? 'token'
    : prompt.error?.code === 'PASSWORD_INVALID' || prompt.error?.code === 'PASSWORD_REQUIRED' ? 'password'
    : undefined;
  const inlineLogin = desktopHome && !prompt.target.fileTransfer;
  return (
    <PasswordModal
      locale={locale}
      opener={model.switchOpener}
      submitLabel={inlineLogin ? t(locale, 'remoteLogin') : undefined}
      tokenOnly={inlineLogin && promptNeedsToken && !prompt.requirePassword && field !== 'password'}
      targetLabel={model.activeTargetLabel}
      password={prompt.password}
      rememberPassword={prompt.remember}
      hasSavedPassword={hasSavedPassword(model.savedPasswordKeys, pendingDeviceKey)}
      gatewayToken={prompt.token}
      authRequired={promptNeedsToken}
      rememberSession={rememberSession}
      canPersistSession={canPersistSession}
      persistentSessionDays={persistentSessionDays}
      error={prompt.inputError ? t(locale, prompt.inputError) : error && [error.title, error.message].filter(Boolean).join(' · ')}
      errorField={field}
      isConnecting={model.isConnecting}
      onChangePassword={password => editPrompt({ password, inputError: undefined, error: field === 'token' ? prompt.error : undefined })}
      onChangeRememberPassword={remember => {
        if (remember) model.requestRemember?.(() => editPrompt({ remember: true }));
        else editPrompt({ remember: false });
      }}
      onClearSavedPassword={() => {
        model.onClearSavedPassword(pendingDeviceKey);
        editPrompt({ password: '', remember: false, inputError: undefined, error: field === 'token' ? prompt.error : undefined });
      }}
      onChangeGatewayToken={token => editPrompt({ token, inputError: undefined, error: field === 'password' ? prompt.error : undefined })}
      onChangeRememberSession={remember => editPrompt({ rememberSession: remember })}
      onSubmit={model.handleConfirmPasswordConnect}
      onClose={model.closePasswordPrompt}
    />
  );
}
