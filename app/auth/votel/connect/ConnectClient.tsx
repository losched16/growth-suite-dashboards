'use client';
// postMessage protocol (v1). Every inbound message must come from window.parent AND from an exact configured origin.
//   iframe -> parent  gsd:ready          { version:1, binding, reason:'initial'|'reauth' }
//   parent -> iframe  gsd:handoff        { status:'ok'|'select_school', code, schools?:[{id,name}], preselected? }
//   iframe -> parent  gsd:authenticated  { schoolName, expiresIn }
//   iframe -> parent  gsd:error          { error }
// The binding lives only in this page's memory (no localStorage/sessionStorage) and must be sent to the exchange
// endpoint by the parent, so a handoff code can only be redeemed by the iframe instance that asked for it.
import { useEffect, useRef, useState } from 'react';

type School = { id: string; name: string };
type Handoff = { status: 'ok' | 'select_school'; code: string; schools?: School[]; preselected?: string | null };

export function ConnectClient({ parentOrigins, next, reason }: { parentOrigins: string[]; next: string; reason: 'initial' | 'reauth' }) {
  const [state, setState] = useState<'waiting' | 'select' | 'signing' | 'error'>('waiting');
  const [schools, setSchools] = useState<School[]>([]);
  const [msg, setMsg] = useState('');
  const binding = useRef('');
  const handoff = useRef<Handoff | null>(null);
  const done = useRef(false);

  const tell = (m: Record<string, unknown>) => parentOrigins.forEach((o) => { try { window.parent.postMessage(m, o); } catch { /* wrong origin: browser drops it */ } });

  async function redeem(code: string, schoolId?: string) {
    setState('signing');
    try {
      const r = await fetch('/api/auth/votel/redeem', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, binding: binding.current, school_id: schoolId, next }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { done.current = false; setState('error'); setMsg(r.status === 403 ? 'Your account is not set up for a school here yet. Ask your administrator.' : 'Sign-in could not be completed. Please reload.'); tell({ type: 'gsd:error', error: j.error ?? 'redeem_failed' }); return; }
      done.current = true;
      tell({ type: 'gsd:authenticated', schoolName: j.school_name ?? null, expiresIn: j.expires_in ?? null });
      window.location.replace(j.redirect);
    } catch { setState('error'); setMsg('Network problem. Please reload.'); tell({ type: 'gsd:error', error: 'network' }); }
  }

  useEffect(() => {
    const bytes = new Uint8Array(24); crypto.getRandomValues(bytes);
    binding.current = btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' })[c as '+' | '/' | '='] ?? '');
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== window.parent || !parentOrigins.includes(ev.origin)) return; // exact origin AND parent window
      const d = ev.data as { type?: string } & Partial<Handoff>;
      if (!d || d.type !== 'gsd:handoff' || typeof d.code !== 'string' || done.current) return;
      done.current = true; handoff.current = d as Handoff;
      if (d.status === 'select_school' && Array.isArray(d.schools)) { setSchools(d.schools.map((s) => ({ id: String(s.id), name: String(s.name) }))); setState('select'); done.current = false; }
      else void redeem(d.code);
    };
    window.addEventListener('message', onMessage);
    let tries = 0;
    const send = () => { if (done.current || tries++ > 15) return; tell({ type: 'gsd:ready', version: 1, binding: binding.current, reason }); };
    send(); const t = setInterval(send, 2000);
    return () => { window.removeEventListener('message', onMessage); clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <main className="min-h-screen bg-gray-50 flex items-center justify-center p-6" data-testid="votel-connect" data-state={state}>
      <div className="w-full max-w-sm rounded-lg border border-gray-200 bg-white p-6 text-center shadow-sm">
        <p className="text-sm font-semibold text-emerald-700">Growth Suite</p>
        {state === 'waiting' && <p className="mt-2 text-sm text-gray-600">Signing you in…</p>}
        {state === 'signing' && <p className="mt-2 text-sm text-gray-600">Opening your school…</p>}
        {state === 'error' && <p className="mt-2 text-sm text-red-700" role="alert">{msg}</p>}
        {state === 'select' && (
          <div className="mt-3 text-left">
            <p className="mb-2 text-sm text-gray-700">Choose a school</p>
            <ul className="space-y-2">
              {schools.map((s) => (
                <li key={s.id}><button type="button" data-testid="school-option" onClick={() => handoff.current && void redeem(handoff.current.code, s.id)} className="w-full rounded border border-gray-300 px-3 py-2 text-left text-sm hover:bg-emerald-50">{s.name}</button></li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </main>
  );
}
