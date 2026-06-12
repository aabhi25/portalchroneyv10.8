import crypto from 'crypto';

/**
 * TopScholar launch-token handshake.
 *
 * The host app (TopScholar web/mobile) opens the chatbot with a signed token that
 * carries ONLY: cp_id (the content-package partition key), studentId and name.
 * Board / medium / grade are NOT in the token — they are reverse-derived for
 * display from the admin-uploaded cp_id mapping sheet.
 *
 * Token format (compact, dependency-free HMAC):
 *   base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload, secret))
 */

export interface LaunchTokenPayload {
  cpId: string;
  studentId?: string | null;
  name?: string | null;
  iat?: number; // issued-at (seconds)
  exp?: number; // optional expiry (seconds)
}

export interface DerivedHandoff {
  cpId: string;
  studentId: string | null;
  studentName: string | null;
  source: 'signed' | 'uat_plain';
}

function b64urlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str: string): Buffer {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export function signLaunchToken(secret: string, payload: LaunchTokenPayload): string {
  const body = { iat: Math.floor(Date.now() / 1000), ...payload };
  const json = Buffer.from(JSON.stringify(body), 'utf8');
  const encoded = b64urlEncode(json);
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest();
  return `${encoded}.${b64urlEncode(sig)}`;
}

export function verifyLaunchToken(secret: string, token: string): LaunchTokenPayload | null {
  try {
    const [encoded, sig] = token.split('.');
    if (!encoded || !sig) return null;

    const expected = crypto.createHmac('sha256', secret).update(encoded).digest();
    const got = b64urlDecode(sig);
    if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) {
      return null;
    }

    const payload = JSON.parse(b64urlDecode(encoded).toString('utf8')) as LaunchTokenPayload;
    if (!payload || typeof payload.cpId !== 'string' || !payload.cpId) return null;
    if (payload.exp && Math.floor(Date.now() / 1000) > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Derive the curriculum handoff (cp_id + student identity) from request inputs.
 * Prefers a signed token; falls back to a plain cp_id param ONLY when the account
 * has UAT plain-cp_id mode enabled (used until the client's signing backend is ready).
 */
export function deriveHandoff(
  cfg: { tokenSecret: string | null; uatPlainCpId: boolean },
  input: { token?: string | null; cpId?: string | null },
): DerivedHandoff | null {
  if (input.token && cfg.tokenSecret) {
    const payload = verifyLaunchToken(cfg.tokenSecret, input.token);
    if (payload) {
      return {
        cpId: payload.cpId,
        studentId: payload.studentId ?? null,
        studentName: payload.name ?? null,
        source: 'signed',
      };
    }
    // Invalid signature => do not silently fall back to plain cp_id.
    return null;
  }

  if (cfg.uatPlainCpId && input.cpId) {
    return { cpId: input.cpId, studentId: null, studentName: null, source: 'uat_plain' };
  }

  return null;
}
