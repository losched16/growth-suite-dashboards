// Layout used when a school management page is embedded in the Growth Suite (Votel) sidebar
// (?chrome=embed). Growth Suite provides the navigation, so this renders NO app sidebar: a slim,
// branded context bar (school name) and the page content using the whole viewport. Responsive:
// tight padding on phones, wide content area on desktop, wide tables scroll inside their own box
// instead of the page. Authorization is enforced by the school layout/proxy before this renders.

export function EmbeddedFrame({ schoolName, children }: { schoolName: string; children: React.ReactNode }) {
  return (
    <div data-testid="embedded-frame" className="flex min-h-dvh flex-col bg-slate-50 text-slate-900">
      <div className="flex items-center gap-2 border-b border-emerald-800 bg-emerald-700 px-3 py-1.5 text-xs text-white sm:px-6">
        <span aria-hidden className="inline-block h-2 w-2 rounded-full bg-emerald-200" />
        <span className="font-semibold tracking-wide">Growth Suite</span>
        <span className="text-emerald-100">·</span>
        <span className="truncate text-emerald-50">{schoolName}</span>
      </div>
      <div className="min-w-0 flex-1 overflow-x-auto px-3 py-4 sm:px-6 sm:py-6 [&_main]:min-h-0 [&_main]:bg-transparent [&_main]:p-0">{children}</div>
    </div>
  );
}
