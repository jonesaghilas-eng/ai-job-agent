import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { getProfile, upsertDocument, deleteNode, ProfileKind } from '@/lib/profile';
import { prisma } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const MAX_BYTES = 8_000_000; // 8 MB

/** List documents or download a single document by id. */
export async function GET(req: Request) {
  return withUser(async (user) => {
    const url = new URL(req.url);
    const id = url.searchParams.get('id');
    if (id) {
      const node = await prisma.profileNode.findFirst({
        where: { id, user_id: user.id, kind: ProfileKind.DOCUMENT },
      });
      if (!node) return NextResponse.json({ success: false, error: 'Not found' }, { status: 404 });
      const value = node.value as Record<string, unknown>;
      const file = typeof value.file === 'string' ? value.file : '';
      const mime = typeof value.mime === 'string' ? value.mime : 'application/octet-stream';
      const filename = typeof value.filename === 'string' ? value.filename : 'document';
      const buf = Buffer.from(file, 'base64');
      if (buf.length === 0) return NextResponse.json({ success: false, error: 'File is empty' }, { status: 404 });
      return new Response(new Uint8Array(buf), {
        status: 200,
        headers: {
          'Content-Type': mime,
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    const profile = await getProfile(user);
    return NextResponse.json({
      success: true,
      documents: profile.documents.map((d) => ({ id: d.id, name: d.name, filename: d.filename, mime: d.mime, type: d.type })),
    });
  });
}

/** Upload a document (cover letter, certificate, etc.) as a ProfileNode document. */
export async function POST(req: Request) {
  return withUser(async (user) => {
    let file: File | null = null;
    let type: string | null = null;
    let name: string | null = null;
    try {
      const form = await req.formData();
      const f = form.get('file');
      if (f instanceof File) file = f;
      type = form.get('type')?.toString() ?? 'other';
      name = form.get('name')?.toString() ?? '';
    } catch {
      return NextResponse.json({ success: false, error: 'Expected a file upload' }, { status: 400 });
    }
    if (!file) return NextResponse.json({ success: false, error: 'No file provided' }, { status: 400 });

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length === 0) return NextResponse.json({ success: false, error: 'Empty file' }, { status: 400 });
    if (bytes.length > MAX_BYTES) {
      return NextResponse.json({ success: false, error: 'File too large (max 8 MB)' }, { status: 413 });
    }

    const base64 = Buffer.from(bytes).toString('base64');
    const safeType: 'cv' | 'cover_letter' | 'certificate' | 'other' =
      type === 'cv' || type === 'cover_letter' || type === 'certificate' || type === 'other' ? type : 'other';
    const docName = name?.trim() || file.name;
    const doc = await upsertDocument(user.id, {
      name: docName,
      filename: file.name,
      mime: file.type || 'application/octet-stream',
      file: base64,
      type: safeType,
    });
    return NextResponse.json({ success: true, document: { id: doc.id, name: doc.name, filename: doc.filename, mime: doc.mime, type: doc.type } });
  });
}

/** Delete a document by id. */
export async function DELETE(req: Request) {
  return withUser(async (user) => {
    const id = new URL(req.url).searchParams.get('id');
    if (!id) return NextResponse.json({ success: false, error: 'Missing id' }, { status: 400 });
    const ok = await deleteNode(user.id, id);
    if (!ok) return NextResponse.json({ success: false, error: 'Not found' }, { status: 404 });
    return NextResponse.json({ success: true });
  });
}
