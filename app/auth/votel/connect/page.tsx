// Growth Suite Connect handoff page. Loaded inside the native app's iframe. It never sees an identity token:
// the parent exchanges the token server-side/over HTTPS and passes only a single-use handoff code via postMessage.
import { notFound } from 'next/navigation';
import { loadVotelSsoConfig, votelSsoEnabled } from '@/lib/auth/votel-sso/config';
import { ConnectClient } from './ConnectClient';

export const dynamic = 'force-dynamic';

export default async function Page({ searchParams }: { searchParams: Promise<{ next?: string; reason?: string }> }) {
  if (!votelSsoEnabled()) notFound();
  const cfg = loadVotelSsoConfig();
  const sp = await searchParams;
  if (!cfg.ok) return <main className="p-6 text-sm text-gray-600">Single sign-on is not available right now.</main>;
  return <ConnectClient parentOrigins={cfg.config.allowedOrigins} next={typeof sp.next === 'string' ? sp.next : ''} reason={sp.reason === 'reauth' ? 'reauth' : 'initial'} />;
}
