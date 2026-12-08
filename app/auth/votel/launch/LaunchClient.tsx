'use client';
// Direct Votel sidebar SSO launcher: asks the exact trusted parent window for its token, exchanges it for the HttpOnly session
// cookie, then opens the approved dashboard page. The token is never rendered, stored, logged or put in a URL.
import { useEffect, useRef, useState } from 'react';

export function LaunchClient({ parentOrigin, next }: { parentOrigin: string | null; next: string | null }) {
  const [status, setStatus] = useState(() => (!parentOrigin ? 'launcher is not configured (fails closed)' : typeof window !== 'undefined' && window.parent === window ? 'open this page from the Growth Suite sidebar' : 'signing you in…'));
  const used = useRef(false);
  useEffect(() => {
    if (!parentOrigin || window.parent === window) return;
    const onMessage = async (ev: MessageEvent) => {
      if (ev.source !== window.parent || ev.origin !== parentOrigin) return;
      const d = ev.data as { source?: string; type?: string; token?: unknown };
      if (!d || d.source !== 'votel-embed-sso-host' || d.type !== 'auth' || typeof d.token !== 'string' || used.current) return;
      used.current = true;
      try {
        const r = await fetch('/api/auth/votel/session', { method: 'POST', credentials: 'include', headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message_origin: ev.origin }) });
        const j = await r.json().catch(() => ({}));
        if (r.ok && typeof j.location_id === 'string') { window.location.replace(next ?? `/school/${encodeURIComponent(j.location_id)}/votel-forms?chrome=embed`); return; }
        setStatus(r.status === 403 ? 'Your account does not have access to this school’s dashboard. Ask a school administrator.' : 'Sign-in could not be verified. Reload from the Growth Suite sidebar.');
      } catch { setStatus('Network error. Reload from the Growth Suite sidebar.'); }
    };
    window.addEventListener('message', onMessage);
    const ask = () => window.parent.postMessage({ source: 'votel-embed-sso', type: 'request' }, parentOrigin);
    ask(); const t = setInterval(() => { if (!used.current) ask(); }, 2000); const stop = setTimeout(() => clearInterval(t), 20000);
    return () => { window.removeEventListener('message', onMessage); clearInterval(t); clearTimeout(stop); };
  }, [parentOrigin, next]);
  return <main className="p-6 text-sm text-gray-700" data-testid="launch" data-status={status}>{status}</main>;
}
