import { useEffect, useState } from 'react';
import { readLog, subscribeLog } from '../../lib/errorLog';
import { formatConnectionError } from '../../lib/errors';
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
  return <section className="rd-settings-card" data-testid="error-log">
    <div className="settings-option-row">
      <span className="rd-settings-description">{t(locale, 'logRetention')}</span>
      <button type="button" className="rd-btn" disabled={!snapshot?.entries.length} data-testid="export-error-log" onClick={download}>{t(locale, 'logExport')}</button>
    </div>
    {snapshot?.temporary && <p role="status">{t(locale, 'logTemporary')}</p>}
    {snapshot?.entries.length === 0 && <p className="rd-settings-description">{t(locale, 'logEmpty')}</p>}
    <ol className="m-0 list-none p-0">{snapshot?.entries.map((entry, index) => {
      const f = entry.failure;
      return <li key={entry.time + index} className="border-t border-[var(--line)] py-2 text-sm">
        <div><time dateTime={entry.time}>{new Date(entry.time).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en')}</time>
          {' · '}{t(locale, entry.level === 'error' ? 'logError' : 'logWarning')}</div>
        <strong>{t(locale, entry.event)}</strong>
        {f && f.code !== 'UNKNOWN' && <span>{' · '}{formatConnectionError(locale, { code: f.code, stage: f.stage ?? 'session', detail: '' }).title}</span>}
        <div className="rd-settings-description break-words">{[f?.reason, f?.code, f?.stage, f?.webRtcPhase, f?.exception, f?.systemCode,
          f?.line && f.line + ':' + f.column, entry.httpStatus && 'HTTP ' + entry.httpStatus].filter(Boolean).join(' · ')}</div>
      </li>;
    })}</ol>
  </section>;
}
