import '../../src/index.css';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { ConnectPasswordPrompt, useConnectForm } from '../../src/components/ConnectForm';
import { ClassicHomeView } from '../../src/components/home/classic/ClassicHomeView';
import { DesktopHomeView } from '../../src/components/home/desktop/DesktopHomeView';
import { deviceKeyFor, type SavedDevice } from '../../src/lib/devices';
import type { ConnectionMode, ConnectionPhase, ConnectRequest } from '../../src/types';

const devices: SavedDevice[] = [
  { key: 'one', mode: 'id', peerId: '123456789', idServer: 'local.test', hostname: 'Office', alias: 'Desk One' },
  { key: 'two', mode: 'id', peerId: '123456780', idServer: 'remote.test', hostname: 'Studio', alias: 'Desk Two' },
  { key: 'lan', mode: 'direct', host: '192.0.2.8', port: '21125', hostname: 'Test PC', alias: 'Lab PC' },
  ...Array.from({ length: 30 }, (_, i) => ({
    key: String(i), mode: 'id', peerId: String(700100000 + i), idServer: 'local.test', hostname: 'PC ' + i,
  })),
].map(device => ({ ...device, mode: device.mode as ConnectionMode, platform: 'Windows', lastConnectedAt: 1, favorite: false }));
const savedPasswords = Object.fromEntries(devices.slice(3, -1).map(device => [deviceKeyFor(device), 'fixture']));
const requests: ConnectRequest[] = [];
const noop = () => {};

function Home({ windows, mobile }: { windows: boolean; mobile: boolean }) {
  const [mode, setMode] = useState<ConnectionMode>('id');
  const [fields, setFields] = useState({ peerId: '', host: '', port: '21118' });
  const [phase, setPhase] = useState<ConnectionPhase>('idle');
  const model = useConnectForm({
    mode, ...fields, inlineLogin: windows, locale: 'en', directIpEnabled: true, phase,
    devices, idServer: 'local.test', serverKey: '', relayServer: '', forceRelay: false, detail: '', sessionWarning: null,
    savedPasswordKeys: new Set(Object.keys(savedPasswords)),
    resolveDevicePassword: async key => savedPasswords[key] ?? '',
    gatewayTokenNeedsInput: false, webRtcMode: 'auto',
    onChangeMode: setMode, onChangeField: (field, value) => setFields(prev => ({ ...prev, [field]: value })),
    onConnect: request => { if (request) requests.push(request); setPhase('connecting'); },
    onDisconnect: () => setPhase('idle'), onClearSavedPassword: noop,
    onDismissError: () => setPhase('idle'), onClose: noop, openNetworkServerSetup: noop,
  });
  const props = { model, settingsButton: useRef<HTMLButtonElement>(null), onOpenSettings: noop };
  return <div className={windows ? 'rd-mobile-shell rd-desktop-home' : 'rd-mobile-shell'}
    data-home-style={windows ? 'windows' : 'classic'}>
    {windows ? <DesktopHomeView {...props} /> :
      <ClassicHomeView {...props} isDesktop={!mobile} devices={devices} savedPasswords={savedPasswords} onClose={noop}
        onToggleFavorite={noop} onClearSavedPassword={noop} onRemoveDevice={noop} />}
    <ConnectPasswordPrompt model={model} desktopHome={windows} />
    <button id="fail-request" hidden onClick={() => setPhase('error')} />
  </div>;
}

const root = createRoot(document.body.appendChild(document.createElement('main')));
let revision = 0;
Object.assign(window, {
  homeInput: { status: 'passed', requests, reset(windows: boolean, mobile = false) {
    requests.length = 0;
    flushSync(() => root.render(<Home key={++revision} windows={windows} mobile={mobile} />));
  } },
});
