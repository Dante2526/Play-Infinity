/** Native API requests must never inherit a developer's Vite proxy address. */
export function getApiBaseUrl(): string {
  if (typeof window === 'undefined') return '';
  const protocol = window.location?.protocol;
  const native = (window as any).Capacitor?.isNativePlatform?.() || protocol === 'capacitor:' || protocol === 'file:';
  return native ? 'https://play-infinity.stream' : '';
}
