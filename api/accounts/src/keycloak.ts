import { randomBytes } from 'node:crypto';
import { Fail } from '../../lib/errors.ts';

/**
 * Staff directory lives in Keycloak (realm makon-staff). Accounts talks to the Keycloak admin REST
 * API with a confidential service-account client that has realm-management view-users/manage-users.
 */
export const STAFF_ROLES = ['ADMIN', 'MODERATOR', 'ANALYST', 'MARKETER', 'SUPPORT', 'FINANCE'] as const;
export type StaffRole = typeof STAFF_ROLES[number];
/** ADMIN is granted only when the system is set up (realm import / create-staff-user.sh), never from the panel. */
export const GRANTABLE: readonly StaffRole[] = STAFF_ROLES.filter(r => r !== 'ADMIN');

type Cfg = { url: string; realm: string; clientId: string; clientSecret: string };

export class KeycloakAdmin {
  private token: { value: string; exp: number } | null = null;
  readonly cfg: Cfg;
  constructor(cfg: Cfg) { this.cfg = cfg; }
  get configured() { return Boolean(this.cfg.url && this.cfg.clientSecret); }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.exp > Date.now() + 10_000) return this.token.value;
    const r = await fetch(`${this.cfg.url}/realms/${this.cfg.realm}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (!r?.ok) throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'keycloak' });
    const j = await r.json() as { access_token: string; expires_in: number };
    this.token = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    return j.access_token;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T; location?: string }> {
    if (!this.configured) throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'keycloak', reason: 'not_configured' });
    const r = await fetch(`${this.cfg.url}/admin/realms/${this.cfg.realm}${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (!r) throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'keycloak' });
    if (r.status === 404) throw new Fail('NOT_FOUND');
    if (r.status === 409) throw new Fail('ALREADY_EXISTS', { field: 'email' });
    if (r.status >= 400) throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'keycloak', status: r.status });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : undefined) as T, location: r.headers.get('location') ?? undefined };
  }

  private async rolesOf(id: string): Promise<StaffRole[]> {
    const { json } = await this.call<{ name: string }[]>('GET', `/users/${id}/role-mappings/realm`);
    return json.map(r => r.name).filter((n): n is StaffRole => (STAFF_ROLES as readonly string[]).includes(n));
  }

  async list(search?: string) {
    const q = new URLSearchParams({ max: '200', briefRepresentation: 'false', ...(search ? { search } : {}) });
    const { json } = await this.call<KcUser[]>('GET', `/users?${q}`);
    return Promise.all(json.map(async u => view(u, await this.rolesOf(u.id))));
  }

  async get(id: string) {
    const { json } = await this.call<KcUser>('GET', `/users/${id}`);
    return view(json, await this.rolesOf(id));
  }

  async create(input: { email: string; firstName: string; lastName: string; roles: StaffRole[] }) {
    const tempPassword = randomBytes(12).toString('base64url') + 'A1!';
    const res = await this.call('POST', '/users', {
      username: input.email, email: input.email, firstName: input.firstName, lastName: input.lastName, enabled: true, emailVerified: true,
      // Sign-in happens on the admin panel's own page (direct grant), which cannot run Keycloak
      // required actions, so the first password is a normal one and 2FA is opt-in per user.
      requiredActions: [],
      credentials: [{ type: 'password', value: tempPassword, temporary: false }],
    });
    const id = res.location?.split('/').pop();
    if (!id) throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'keycloak' });
    await this.setRoles(id, input.roles);
    return { user: await this.get(id), tempPassword };
  }

  async setRoles(id: string, roles: StaffRole[]) {
    const current = await this.rolesOf(id);
    if (current.includes('ADMIN') !== roles.includes('ADMIN')) throw new Fail('FORBIDDEN', { field: 'roles', reason: 'admin_role_fixed' });
    const all = (await this.call<{ id: string; name: string }[]>('GET', '/roles')).json;
    const pick = (names: string[]) => all.filter(r => names.includes(r.name)).map(r => ({ id: r.id, name: r.name }));
    const add = roles.filter(r => !current.includes(r));
    const remove = current.filter(r => !roles.includes(r));
    if (add.length) await this.call('POST', `/users/${id}/role-mappings/realm`, pick(add));
    if (remove.length) await this.call('DELETE', `/users/${id}/role-mappings/realm`, pick(remove));
  }

  async setEnabled(id: string, enabled: boolean) {
    const u = await this.get(id);
    if (u.roles.includes('ADMIN') && !enabled) throw new Fail('FORBIDDEN', { reason: 'cannot_block_admin' });
    await this.call('PUT', `/users/${id}`, { enabled });
    if (!enabled) await this.call('POST', `/users/${id}/logout`);
  }
}

type KcUser = { id: string; username: string; email?: string; firstName?: string; lastName?: string; enabled: boolean; createdTimestamp?: number; requiredActions?: string[] };
function view(u: KcUser, roles: StaffRole[]) {
  return {
    id: u.id, email: u.email ?? u.username, first_name: u.firstName ?? '', last_name: u.lastName ?? '', enabled: u.enabled, roles,
    created_at: u.createdTimestamp ? new Date(u.createdTimestamp).toISOString() : null,
    pending_setup: (u.requiredActions ?? []).length > 0,
  };
}
