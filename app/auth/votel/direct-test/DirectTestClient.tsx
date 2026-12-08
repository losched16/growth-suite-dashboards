'use client';
// Phase 1 diagnostic: requests the Votel sidebar SSO token from the parent, sends it (Authorization header) to the
// server verifier and renders ONLY the redacted report. Never renders, logs or stores the token.
import { useEffect, useRef, useState } from 'react';

export function DirectTestClient({ parentOrigin }: { parentOrigin: string | null }) {
  const [report, setReport] = useState<Record<string, unknown> | null>(null);
  const [status, setStatus] = useState(() => (!parentOrigin ? 'diagnostic is not configured (fails closed)' : typeof window !== 'undefined' && window.parent === window ? 'open this page from the Votel sidebar (it is not framed)' : 'waiting for Votel…'));
  const used = useRef(false);

  useEffect(() => {
    if (!parentOrigin || window.parent === window) return;
    const onMessage = async (ev: MessageEvent) => {
      if (ev.source !== window.parent || ev.origin !== parentOrigin) return;            // exact window + exact origin
      const d = ev.data as { source?: string; type?: string; token?: unknown };
      if (!d || d.source !== 'votel-embed-sso-host' || d.type !== 'auth' || typeof d.token !== 'string') return;
      if (used.current) return; used.current = true;                                   // one verification per page load
      setStatus('verifying…');
      let token: string | null = d.token;
      try {
        // Integrity probe: length + SHA-256 prefix of exactly what arrived from the parent (the token itself is never shown or stored).
        const dig = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
        const fp = Array.from(new Uint8Array(dig)).map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 12);
        const r = await fetch('/api/auth/votel/direct-verify', { method: 'POST', credentials: 'omit', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message_origin: ev.origin, client_token_fp: fp, client_token_length: token.length }) });
        setReport({ http_status: r.status, ...(await r.json().catch(() => ({ reason: 'non_json_response' }))) });
        setStatus('done');
      } catch { setStatus('network error'); }
      token = null; void token;
    };
    window.addEventListener('message', onMessage);
    // Request the token; target origin is the exact trusted parent, so no other window can receive the request.
    const ask = () => window.parent.postMessage({ source: 'votel-embed-sso', type: 'request' }, parentOrigin);
    ask(); const t = setInterval(() => { if (!used.current) ask(); }, 2000); const stop = setTimeout(() => clearInterval(t), 20000);
    return () => { window.removeEventListener('message', onMessage); clearInterval(t); clearTimeout(stop); };
  }, [parentOrigin]);

  return (
    <main className="min-h-screen bg-gray-50 p-4 text-sm text-gray-800" data-testid="direct-test" data-status={status}>
      <h1 className="font-semibold">Growth Suite — direct SSO diagnostic (redacted, no access granted)</h1>
      <p className="mt-1 text-gray-600">Status: {status}</p>
      {report && <pre className="mt-3 overflow-auto rounded border bg-white p-3 text-xs" data-testid="report">{JSON.stringify(report, null, 2)}</pre>}
    </main>
  );
}
