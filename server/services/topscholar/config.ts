import type { BusinessAccount } from '@shared/schema';

/**
 * Resolved TopScholar curriculum-mode configuration for a business account.
 * Everything here is config-driven so the same code path works against the
 * local pgvector stand-in now and the client's hosted DB/CMS later.
 */
export interface TopscholarConfig {
  ragEnabled: boolean;
  contentDbUrl: string | null; // null => use the local DB as the content store (stand-in). postgres:// => pgvector, mongodb(+srv):// => Atlas
  contentDbName: string | null; // MongoDB Atlas database name (mongodb only)
  contentDbIndex: string | null; // MongoDB Atlas Vector Search index name (mongodb only)
  storeType: 'pgvector' | 'mongodb'; // derived from contentDbUrl
  // Content Bundle API (plan-and-promo service). apiBaseUrl is the origin
  // (e.g. https://cms-uat.toppscholars.com); the connector appends the fixed path.
  apiBaseUrl: string | null;
  apiToken: string | null; // optional Bearer (UAT has no auth)
  autoSyncEnabled: boolean;
  syncMode: 'sample' | 'full';
  syncIntervalMinutes: number;
  tokenSecret: string | null;
  uatPlainCpId: boolean;
}

/**
 * Hard single-tenant gate. TopScholar curriculum mode is feature-scoped to ONE
 * business account. Even if another account flips `topscholarRagEnabled`, the
 * feature must never activate for them. Overridable via env for staging.
 */
export const TOPSCHOLAR_ACCOUNT_ID =
  process.env.TOPSCHOLAR_ACCOUNT_ID || '1e80bae7-e219-4769-824d-ee027770cd7d';

export function isTopscholarAccount(businessAccountId: string | null | undefined): boolean {
  return !!businessAccountId && businessAccountId === TOPSCHOLAR_ACCOUNT_ID;
}

export function getTopscholarConfig(account: Pick<BusinessAccount,
  | 'id'
  | 'topscholarRagEnabled'
  | 'topscholarContentDbUrl'
  | 'topscholarContentDbName'
  | 'topscholarContentDbIndex'
  | 'topscholarApiBaseUrl'
  | 'topscholarApiToken'
  | 'topscholarAutoSyncEnabled'
  | 'topscholarSyncMode'
  | 'topscholarSyncIntervalMinutes'
  | 'topscholarTokenSecret'
  | 'topscholarUatPlainCpId'
>): TopscholarConfig {
  // Hard tenant gate: curriculum mode is hardcoded ON for the one allowed
  // account. It is derived purely from account identity — there is no
  // configurable enable flag, so it can never be turned off.
  const allowed = isTopscholarAccount(account.id);
  const contentDbUrl = account.topscholarContentDbUrl || null;
  const storeType: 'pgvector' | 'mongodb' = isMongoConnectionString(contentDbUrl) ? 'mongodb' : 'pgvector';
  const syncMode: 'sample' | 'full' = account.topscholarSyncMode === 'sample' ? 'sample' : 'full';
  const interval = Number(account.topscholarSyncIntervalMinutes);
  return {
    ragEnabled: allowed,
    contentDbUrl,
    contentDbName: account.topscholarContentDbName || null,
    contentDbIndex: account.topscholarContentDbIndex || null,
    storeType,
    apiBaseUrl: account.topscholarApiBaseUrl || null,
    apiToken: account.topscholarApiToken || null,
    autoSyncEnabled: allowed && account.topscholarAutoSyncEnabled === 'true',
    syncMode,
    syncIntervalMinutes: Number.isFinite(interval) && interval >= 5 ? interval : 1440,
    tokenSecret: account.topscholarTokenSecret || null,
    uatPlainCpId: allowed && account.topscholarUatPlainCpId === 'true',
  };
}

/** True when the content-DB connection string targets MongoDB Atlas (vs pgvector). */
export function isMongoConnectionString(url: string | null | undefined): boolean {
  if (!url) return false;
  const u = url.trim().toLowerCase();
  return u.startsWith('mongodb://') || u.startsWith('mongodb+srv://');
}

export function isTopscholarRagEnabled(
  account: Pick<BusinessAccount, 'id' | 'topscholarRagEnabled'> | null | undefined,
): boolean {
  // Curriculum mode is hardcoded ON for the single TopScholar account; there is
  // no configurable enable flag to honour.
  return !!account && isTopscholarAccount(account.id);
}

/**
 * SSRF guard for the admin-supplied CMS base URL. Because an admin can store an
 * arbitrary URL that the server later fetches, we restrict it to https on a
 * public host and reject localhost / private / link-local targets. Throws on
 * an unsafe value.
 */
export function assertSafeCmsBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('CMS base URL is not a valid URL.');
  }
  if (url.protocol !== 'https:') {
    throw new Error('CMS base URL must use https.');
  }
  const host = url.hostname.toLowerCase();
  const isIpLiteral = /^[0-9.]+$/.test(host) || host.includes(':');
  const blocked =
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    // Private / loopback / link-local IPv4 ranges and IPv6 loopback/ULA.
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host) ||
    host === '::1' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80');
  if (blocked || (isIpLiteral && blocked)) {
    throw new Error('CMS base URL must point to a public host (private/loopback addresses are not allowed).');
  }
  return url;
}
