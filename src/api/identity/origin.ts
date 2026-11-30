/**
 * True when the browser's Origin header matches one of the app's allowed
 * domains. Entries: "example.com" (exact host, any port), "*.example.com"
 * (subdomains only), "localhost:4000" (host and port must both match).
 * An empty list allows nothing: a new app must name its domains first.
 */
export function originAllowed(origin: string | undefined, allowed: string[]): boolean {
  if (!origin) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  const port = url.port;

  return allowed.some((entry) => {
    const [pattern, wantPort] = entry.toLowerCase().split(':');
    if (wantPort !== undefined && wantPort !== port) return false;
    if (pattern.startsWith('*.')) {
      const base = pattern.slice(2);
      return host.endsWith(`.${base}`);
    }
    return host === pattern;
  });
}
