// A stable, per-install device id so the ledger can attribute check-ins to a
// physical scanning device (multi-gate audit). Not PII; purely local.
// Shared by the Door Manager and the camera scanner (QR-05).
export function getDoorDeviceId(): string {
  try {
    let id = localStorage.getItem('vents_door_device_id');
    if (!id) {
      id = 'dev-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
      localStorage.setItem('vents_door_device_id', id);
    }
    return id;
  } catch {
    return 'dev-unknown';
  }
}
