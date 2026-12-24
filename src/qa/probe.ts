// What the harness can see of a running environment over HTTP: whether it answers its ready path
// and which commit its version path reports. Shared by every deployment adapter.
import type { Environment } from './adapters.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function getJson(url: string, timeoutMs = 3000): Promise<{ status: number; body: unknown } | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: keep the text.
    }
    return { status: response.status, body };
  } catch {
    return null;
  }
}

export async function isReady(environment: Pick<Environment, 'url' | 'readyPath'>): Promise<boolean> {
  return (await getJson(`${environment.url}${environment.readyPath}`))?.status === 200;
}

/** Polls the ready path once a second until it answers 200 or readyTimeoutSeconds pass. */
export async function waitReady(environment: Pick<Environment, 'url' | 'readyPath' | 'readyTimeoutSeconds'>): Promise<boolean> {
  const deadline = Date.now() + environment.readyTimeoutSeconds * 1000;
  do {
    if (await isReady(environment)) return true;
    await sleep(1000);
  } while (Date.now() < deadline);
  return false;
}

/** The body of the version path and the commit it reports, if it reports one as a string. */
export async function reportedVersion(environment: Pick<Environment, 'url' | 'versionPath'>): Promise<{ commit: string | null; body: unknown }> {
  const version = await getJson(`${environment.url}${environment.versionPath}`);
  if (!version || version.status !== 200) return { commit: null, body: version?.body ?? null };
  const commit = (version.body as { commit?: unknown } | null)?.commit;
  return { commit: typeof commit === 'string' && commit.trim() !== '' ? commit.trim() : null, body: version.body };
}
