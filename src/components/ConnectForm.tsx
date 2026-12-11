import { useConnectForm, type ConnectFormModel, type ConnectFormProps } from '../hooks/useConnectForm';
import { formatConnectionError } from '../lib/errors';
import { t } from '../lib/i18n';
import { getSavedPassword } from '../lib/passwords';
import { PasswordModal } from './PasswordModal';

export { useConnectForm, type ConnectFormModel, type ConnectFormProps };

export function ConnectPasswordPrompt({ model, desktopHome = false }: { model: ConnectFormModel; desktopHome?: boolean }) {
  const {
    locale,
    password,
    savedPasswords,
    promptNeedsToken,
    isConnecting,
    onChangeField,
    onClearSavedPassword,
    passwordPromptOpen,
    activeTargetLabel,
    rememberPassword,
    pendingDeviceKey,
    promptGatewayToken,
    setRememberPassword,
    setPromptGatewayToken,
    handleConfirmPasswordConnect,
    setPasswordPromptOpen,
  } = model;
  return (
    <>
      {passwordPromptOpen && (
        <PasswordModal
          locale={locale}
          submitLabel={desktopHome ? t(locale, 'remoteLogin') : undefined}
          tokenOnly={desktopHome && promptNeedsToken && (!model.fileCredentialError || model.fileCredentialError.code === 'GATEWAY_TOKEN_INVALID')}
          targetLabel={activeTargetLabel}
          password={password}
          rememberPassword={rememberPassword}
          hasSavedPassword={Boolean(getSavedPassword(savedPasswords, pendingDeviceKey))}
          gatewayToken={promptGatewayToken}
          authRequired={promptNeedsToken}
          error={model.fileCredentialError && formatConnectionError(locale, model.fileCredentialError).message}
          isConnecting={isConnecting}
          onChangePassword={(val) => onChangeField('password', val)}
          onChangeRememberPassword={setRememberPassword}
          onClearSavedPassword={() => {
            onClearSavedPassword(pendingDeviceKey);
            setRememberPassword(false);
            onChangeField('password', '');
          }}
          onChangeGatewayToken={setPromptGatewayToken}
          onSubmit={handleConfirmPasswordConnect}
          onClose={() => setPasswordPromptOpen(false)}
        />
      )}
    </>
  );
}
