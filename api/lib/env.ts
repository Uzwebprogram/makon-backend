export function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}
export function optional(name: string, fallback = ''): string {
  return process.env[name] || fallback;
}
export function integer(name: string, fallback: number, min = 0, max = 2 ** 31): number {
  const raw = process.env[name];
  const v = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error(`Invalid ${name}`);
  return v;
}
export const url = (name: string, fallback?: string) => (fallback !== undefined ? optional(name, fallback) : required(name)).replace(/\/+$/, '');
