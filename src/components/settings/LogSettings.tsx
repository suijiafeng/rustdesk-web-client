import { useEffect, useState } from 'react';
import { readLog, subscribeLog } from '../../lib/errorLog';
import { t, type Locale } from '../../lib/i18n';

export function LogSettings({ locale }: { locale: Locale }) {
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof readLog>>>();
  useEffect(() => {
    let revision = 0;
    async function refresh() {
      const current = ++revision;
      const result = await readLog();
      if (current === revision) setSnapshot(result);
    }
    const unsubscribe = subscribeLog(refresh);
    window.addEventListener('focus', refresh);
    void refresh();
    return () => { ++revision; unsubscribe(); window.removeEventListener('focus', refresh); };
  }, []);

  function download() {
    if (!snapshot) return;
    const json = JSON.stringify({ version: __APP_VERSION__, exportedAt: new Date().toISOString(), entries: snapshot.entries }, null, 2);
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'rustdesk-web-log-' + new Date().toISOString().replace(/:/g, '-') + '.json';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <section className="rd-settings-card" data-testid="error-log">
      <h3 className="rd-settings-card-title">{t(locale, 'settingsLogs')}</h3>
      <div className="settings-option-row">
        <span className="rd-settings-description">{t(locale, 'logRetention')}</span>
        <button
          type="button"
          className="rd-btn shrink-0"
          disabled={!snapshot?.entries.length}
          data-testid="export-error-log"
          onClick={download}
        >
          {t(locale, 'logExport')}
        </button>
      </div>
      {snapshot?.temporary && <p className="rd-settings-description text-[var(--ink-soft)] mt-2 mb-0" role="status">{t(locale, 'logTemporary')}</p>}
      {snapshot?.entries.length === 0 && <p className="rd-settings-description text-[var(--ink-soft)] mt-2 mb-0">{t(locale, 'logEmpty')}</p>}
    </section>
  );
}
