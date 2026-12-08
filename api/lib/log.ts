/** Structured JSON logs on stdout; never log tokens, phone numbers or init data. */
export function log(level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, service: process.env.SERVICE ?? 'makon', msg, ...fields });
  if (level === 'error') console.error(line); else console.log(line);
}
