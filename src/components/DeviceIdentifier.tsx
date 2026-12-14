import { formatPrimaryId, type SavedDevice } from '../lib/devices';

export function DeviceIdentifier({ device, className }: { device: SavedDevice; className: string }) {
  const label = formatPrimaryId(device);
  // Keep the port visible even when a long hostname or IPv6 address needs to be shortened.
  const portStart = device.mode === 'direct' ? label.lastIndexOf(':') : -1;
  return (
    <bdi className={`flex min-w-0 ${className}`} dir="ltr" title={label}>
      <span className="truncate">{portStart < 0 ? label : label.slice(0, portStart)}</span>
      {portStart >= 0 && <span className="shrink-0">{label.slice(portStart)}</span>}
    </bdi>
  );
}
