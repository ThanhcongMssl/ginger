import { timingSafeEqual } from 'node:crypto';

export const getBearerToken = (auth: string) => {
  if (!auth.startsWith('Bearer ')) return undefined;
  return auth.slice('Bearer '.length);
}

export const checkToken = (input: string | undefined, token : string) => {
  if (!input) return false;
  const a = Buffer.from(input);
  const b = Buffer.from(token);

  return a.length === b.length && timingSafeEqual(a, b);
}