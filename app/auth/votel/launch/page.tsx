import { directSsoEnabled } from '@/lib/auth/votel-sso/direct-runtime';
import { notFound } from 'next/navigation';
import { LaunchClient } from './LaunchClient';

export const dynamic = 'force-dynamic';
type SP = Promise<Record<string, string | string[] | undefined>>;

export default async function Launch({ searchParams }: { searchParams: SP }) {
  if (!directSsoEnabled()) notFound();
  const sp = await searchParams; const n = Array.isArray(sp.next) ? sp.next[0] : sp.next;
  const next = typeof n === 'string' && /^\/school\/[A-Za-z0-9_-]{1,64}(\/[A-Za-z0-9_\-./]{0,200})?(\?[A-Za-z0-9_\-=&%.]{0,200})?$/.test(n) && !n.includes('//') && !n.includes('..') ? n : null; // same-origin /school paths only
  const origin = process.env.VOTEL_MENU_SSO_PARENT_ORIGIN ?? null;
  return <LaunchClient parentOrigin={origin && /^https:\/\/[^/]+$/.test(origin) ? origin : null} next={next} />;
}
