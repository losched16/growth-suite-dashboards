import { notFound } from 'next/navigation';
import { loadMenuSsoConfig, menuSsoDiagnosticEnabled } from '@/lib/auth/votel-sso/menu-sso';
import { DirectTestClient } from './DirectTestClient';

export const dynamic = 'force-dynamic';

export default function Page() {
  if (!menuSsoDiagnosticEnabled()) notFound();
  const cfg = loadMenuSsoConfig();
  return <DirectTestClient parentOrigin={cfg.ok ? cfg.config.parentOrigin : null} />;
}
