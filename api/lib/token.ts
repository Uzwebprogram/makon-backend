import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

/**
 * Client access tokens: compact JWS with EdDSA (Ed25519). Accounts signs with the private key, the
 * gateway verifies with the public key. Staff never get these: staff tokens come from Keycloak.
 */
export const CLIENT_ISSUER = 'makon-accounts';
export const CLIENT_AUDIENCE = 'makon-client-api';
/** sid: the cabinet (web) session the token belongs to; mini-app tokens have none. The gateway checks it is still alive. */
export type ClientClaims = { sub: string; kind: string; iss: string; aud: string; iat: number; exp: number; tg: number; sid?: string };

export function loadKey(pemOrB64: string, kind: 'private' | 'public'): KeyObject {
  const pem = pemOrB64.includes('BEGIN') ? pemOrB64 : Buffer.from(pemOrB64, 'base64').toString('utf8');
  return kind === 'private' ? createPrivateKey(pem) : createPublicKey(pem);
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

export function signClientToken(key: KeyObject, claims: Omit<ClientClaims, 'iss' | 'aud' | 'iat' | 'exp'>, ttlSeconds: number, now = Math.floor(Date.now() / 1000)): string {
  const head = b64({ alg: 'EdDSA', typ: 'JWT' });
  const body = b64({ ...claims, iss: CLIENT_ISSUER, aud: CLIENT_AUDIENCE, iat: now, exp: now + ttlSeconds });
  const sig = sign(null, Buffer.from(`${head}.${body}`), key).toString('base64url');
  return `${head}.${body}.${sig}`;
}

export class InvalidToken extends Error {}

export function verifyClientToken(key: KeyObject, token: string, now = Math.floor(Date.now() / 1000)): ClientClaims {
  const parts = token.split('.');
  if (parts.length !== 3) throw new InvalidToken('format');
  let head: { alg?: string }, claims: ClientClaims;
  try {
    head = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  } catch { throw new InvalidToken('format'); }
  if (head.alg !== 'EdDSA') throw new InvalidToken('alg');
  if (!verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'))) throw new InvalidToken('signature');
  if (claims.iss !== CLIENT_ISSUER || claims.aud !== CLIENT_AUDIENCE) throw new InvalidToken('issuer');
  if (typeof claims.exp !== 'number' || claims.exp < now) throw new InvalidToken('expired');
  if (typeof claims.sub !== 'string') throw new InvalidToken('subject');
  if (claims.sid !== undefined && typeof claims.sid !== 'string') throw new InvalidToken('session');
  return claims;
}
