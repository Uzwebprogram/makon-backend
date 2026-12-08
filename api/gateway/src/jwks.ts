import { createPublicKey, verify, type KeyObject } from 'node:crypto';

export type StaffClaims = {
  sub: string; iss: string; aud?: string | string[]; azp?: string; exp: number; nbf?: number; typ?: string;
  name?: string; preferred_username?: string; realm_access?: { roles?: string[] }; [k: string]: unknown;
};
export class InvalidToken extends Error {}

/**
 * Verifies Keycloak access tokens (RS256) of the staff realm against its JWKS. Keys are cached and
 * refetched when an unknown kid appears (key rotation), at most once per 10 s.
 */
export class Jwks {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  readonly certsUrl: string;
  constructor(certsUrl: string) { this.certsUrl = certsUrl; }

  private async load(): Promise<void> {
    if (Date.now() - this.fetchedAt < 10_000 && this.keys.size) return;
    this.fetchedAt = Date.now();
    const r = await fetch(this.certsUrl, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`jwks ${r.status}`);
    const body = await r.json() as { keys: Record<string, any>[] };
    const map = new Map<string, KeyObject>();
    for (const jwk of body.keys) {
      if (jwk.kty === 'RSA' && jwk.use !== 'enc' && (!jwk.alg || jwk.alg === 'RS256') && typeof jwk.kid === 'string') {
        map.set(jwk.kid, createPublicKey({ key: jwk as any, format: 'jwk' }));
      }
    }
    this.keys = map;
  }

  async key(kid: string): Promise<KeyObject> {
    let found = this.keys.get(kid);
    if (!found) { await this.load(); found = this.keys.get(kid); }
    if (!found) throw new InvalidToken('unknown kid');
    return found;
  }
}

export async function verifyStaffToken(jwks: Jwks, token: string, issuer: string, audience: string, now = Math.floor(Date.now() / 1000)): Promise<StaffClaims> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new InvalidToken('format');
  let header: { alg?: string; kid?: string };
  let claims: StaffClaims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  } catch {
    throw new InvalidToken('format');
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new InvalidToken('alg');
  const key = await jwks.key(header.kid);
  if (!verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, Buffer.from(parts[2], 'base64url'))) throw new InvalidToken('signature');
  if (claims.iss !== issuer) throw new InvalidToken('issuer');
  if (![claims.aud].flat().includes(audience)) throw new InvalidToken('audience');
  if (typeof claims.exp !== 'number' || claims.exp < now - 5) throw new InvalidToken('expired');
  if (typeof claims.nbf === 'number' && claims.nbf > now + 5) throw new InvalidToken('not yet valid');
  if (claims.typ !== undefined && claims.typ !== 'Bearer') throw new InvalidToken('type');
  if (typeof claims.sub !== 'string' || !claims.sub) throw new InvalidToken('subject');
  return claims;
}
