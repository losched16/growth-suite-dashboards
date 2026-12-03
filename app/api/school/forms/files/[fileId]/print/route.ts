// GET /api/school/forms/files/{fileId}/print
//
// Prints a parent-uploaded form attachment WITH the school's legal-requirement
// language added after it (the form's "legal back page" setting,
// portal_form_definitions.print_back_page). Returns one PDF: the uploaded pages,
// then the legal text on its own page — so a single-page upload prints with the
// language on the back of a double-sided sheet.
//
//   - PDF uploads     → the original pages + the legal page(s)
//   - JPG / PNG       → the image on a Letter page + the legal page(s)
//   - anything else   → the original file, untouched (Word, HEIC… can't be merged)
//   - form has no back page text → the original file, untouched
//
// Auth is the same as the staff file route: a school session for the file's school,
// or the embed token (the link opens in a new tab outside the CRM iframe).

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { cookies } from 'next/headers';
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import { query } from '@/lib/db';
import { SCHOOL_SESSION_COOKIE, verifySchoolSession } from '@/lib/auth/school';
import { checkEmbedToken } from '@/lib/auth/embed';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = Promise<{ fileId: string }>;

const PAGE_W = 612;  // US Letter, points
const PAGE_H = 792;
const MARGIN = 54;

// Replace characters the built-in PDF font can't draw so one odd character
// (e.g. a symbol pasted from Word) can't fail the whole print.
function drawable(text: string, font: PDFFont): string {
  const ok = new Set(font.getCharacterSet());
  return Array.from(text.replace(/\t/g, '    ')).map((ch) => {
    const cp = ch.codePointAt(0)!;
    if (ch === '\n') return ch;
    if (ok.has(cp)) return ch;
    if (ch === '–' || ch === '—') return '-';
    if (ch === ' ') return ' ';
    return '?';
  }).join('');
}

function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    if (para.trim() === '') { out.push(''); continue; }
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const trial = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(trial, size) <= maxWidth) { line = trial; continue; }
      if (line) out.push(line);
      // a single very long token: hard-split it
      let w = word;
      while (font.widthOfTextAtSize(w, size) > maxWidth && w.length > 1) {
        let n = w.length - 1;
        while (n > 1 && font.widthOfTextAtSize(w.slice(0, n), size) > maxWidth) n--;
        out.push(w.slice(0, n));
        w = w.slice(n);
      }
      line = w;
    }
    out.push(line);
  }
  return out;
}

async function appendLegalPages(doc: PDFDocument, heading: string, legal: string): Promise<void> {
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const size = 10.5;
  const lead = 14;
  const lines = wrap(drawable(legal, font), font, size, PAGE_W - MARGIN * 2);
  let page = doc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - MARGIN;
  page.drawText(drawable(heading, bold).slice(0, 110), { x: MARGIN, y, size: 8.5, font: bold, color: rgb(0.4, 0.4, 0.4) });
  y -= 26;
  for (const line of lines) {
    if (y < MARGIN) { page = doc.addPage([PAGE_W, PAGE_H]); y = PAGE_H - MARGIN; }
    if (line) page.drawText(line, { x: MARGIN, y, size, font, color: rgb(0.05, 0.05, 0.05) });
    y -= lead;
  }
}

export async function GET(req: NextRequest, { params }: { params: Params }) {
  const { fileId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(fileId)) {
    return NextResponse.json({ error: 'bad_file_id' }, { status: 400 });
  }

  const { rows } = await query<{
    school_id: string; ghl_location_id: string | null; school_name: string | null;
    contents: Buffer; mime_type: string; original_filename: string;
    form_name: string; back_page: string | null;
  }>(
    `SELECT f.school_id, s.ghl_location_id, s.name AS school_name,
            f.contents, f.mime_type, f.original_filename,
            d.display_name AS form_name, d.print_back_page AS back_page
       FROM portal_form_submission_files f
       JOIN schools s ON s.id = f.school_id
       JOIN portal_form_submissions sub ON sub.id = f.submission_id
       JOIN portal_form_definitions d ON d.id = sub.form_definition_id
      WHERE f.id = $1`,
    [fileId],
  );
  if (rows.length === 0) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const row = rows[0];

  const ck = await cookies();
  const session = await verifySchoolSession(ck.get(SCHOOL_SESSION_COOKIE)?.value);
  const sessionOk = !!session && session.school_id === row.school_id;
  const embedToken = req.nextUrl.searchParams.get('embed_token');
  const embedOk = !!embedToken && !!row.ghl_location_id && checkEmbedToken(row.ghl_location_id, embedToken);
  if (!sessionOk && !embedOk) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const safeName = row.original_filename.replace(/[^a-z0-9._-]/gi, '_');
  const original = () => new NextResponse(new Uint8Array(row.contents), {
    status: 200,
    headers: {
      'Content-Type': row.mime_type || 'application/octet-stream',
      'Content-Disposition': `inline; filename="${safeName}"`,
      'Cache-Control': 'private, no-store',
    },
  });

  const legal = row.back_page?.trim();
  const mime = (row.mime_type || '').toLowerCase();
  if (!legal) return original();

  try {
    let doc: PDFDocument;
    if (mime === 'application/pdf') {
      doc = await PDFDocument.load(row.contents, { ignoreEncryption: true });
    } else if (mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/png') {
      doc = await PDFDocument.create();
      const img = mime === 'image/png' ? await doc.embedPng(row.contents) : await doc.embedJpg(row.contents);
      const page = doc.addPage([PAGE_W, PAGE_H]);
      const maxW = PAGE_W - MARGIN, maxH = PAGE_H - MARGIN;
      const scale = Math.min(maxW / img.width, maxH / img.height, 1);
      const w = img.width * scale, h = img.height * scale;
      page.drawImage(img, { x: (PAGE_W - w) / 2, y: (PAGE_H - h) / 2, width: w, height: h });
    } else {
      return original(); // Word / HEIC / etc. can't be merged — print the file as uploaded
    }
    await appendLegalPages(doc, `${row.school_name ?? ''} · ${row.form_name}`.trim(), legal);
    const bytes = await doc.save();
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${safeName.replace(/\.[a-z0-9]+$/i, '')}-with-back-page.pdf"`,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (e) {
    console.error('[forms/files/print] merge failed, returning original:', e instanceof Error ? e.message : String(e));
    return original();
  }
}
