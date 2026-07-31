import { NextResponse } from 'next/server';
import { buildGeneratedCvPdf } from '@/lib/generated-cv-pdf';
import { resolveCurrentCvUpload } from '@/lib/apply/cv-artifact';
import { hashVerifiedCandidateSnapshot } from '@/lib/apply/snapshot-hashes';
import { prisma } from '@/lib/db';
import { verifiedCandidateSnapshot } from '@/lib/profile-memory';
import { withUser } from '@/lib/with-tenant';
import { decryptSecret } from '@/lib/crypto';
import { createHash } from 'node:crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function filenamePart(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 60) || 'Jobb';
}

function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '-').replace(/["\\]/g, '-');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function openArchivedDocument(ciphertext: string | null): {
  bytes: Buffer;
  filename: string;
  mime: string;
  documentHash: string;
  source: string;
} | null {
  if (!ciphertext) return null;
  try {
    const value = JSON.parse(decryptSecret(ciphertext)) as Record<string, unknown>;
    if (
      value.version !== 1 || value.encoding !== 'base64' ||
      typeof value.bytes !== 'string' || typeof value.filename !== 'string' ||
      typeof value.mime !== 'string' || typeof value.documentHash !== 'string' ||
      typeof value.source !== 'string'
    ) return null;
    const bytes = Buffer.from(value.bytes, 'base64');
    if (bytes.length === 0 || sha256(bytes) !== value.documentHash) return null;
    return { bytes, filename: value.filename, mime: value.mime, documentHash: value.documentHash, source: value.source };
  } catch {
    return null;
  }
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; kind: string }> },
) {
  const { id, kind } = await params;
  if (!['cv', 'cover-letter'].includes(kind)) {
    return NextResponse.json({ success: false, error: 'DOCUMENT_NOT_FOUND' }, { status: 404 });
  }
  return withUser(async (user) => {
    const job = await prisma.job.findFirst({ where: { id, user_id: user.id } });
    if (!job) return NextResponse.json({ success: false, error: 'JOB_NOT_FOUND' }, { status: 404 });

    if (kind === 'cv') {
      const terminalTask = await prisma.applyTask.findFirst({
        where: {
          user_id: user.id,
          job_id: job.id,
          status: { in: ['SUBMITTED_VERIFIED', 'SUBMIT_UNVERIFIED', 'POSSIBLY_COMMITTED'] },
        },
        orderBy: { updated_at: 'desc' },
        select: { id: true },
      });
      const audits = await prisma.applicationArtifactAudit.findMany({
        where: { user_id: user.id, job_id: job.id, kind: { in: ['TAILORED_CV', 'ORIGINAL_CV'] } },
        orderBy: { created_at: 'desc' },
        take: 20,
      });
      const archivedAudit = terminalTask
        ? audits.find((audit) => audit.apply_task_id === terminalTask.id) ?? audits[0]
        : audits[0];
      const archived = openArchivedDocument(archivedAudit?.encrypted_content ?? null);
      if (archived) {
        return new NextResponse(new Uint8Array(archived.bytes), {
          headers: {
            'Content-Type': archived.mime,
            'Content-Disposition': attachment(archived.filename),
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Nexus-Document-Hash': archived.documentHash,
            'X-Nexus-Document-Source': archived.source,
            'X-Nexus-Archive': 'exact-submission-bytes',
          },
        });
      }
      const facts = await verifiedCandidateSnapshot(user.id);
      const upload = await resolveCurrentCvUpload(prisma, user, job, hashVerifiedCandidateSnapshot(facts));
      if (!upload) return NextResponse.json({ success: false, error: 'CV_NOT_AVAILABLE' }, { status: 404 });
      return new NextResponse(new Uint8Array(upload.bytes), {
        headers: {
          'Content-Type': upload.mime,
          'Content-Disposition': attachment(upload.filename),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Nexus-Document-Hash': upload.documentHash,
          'X-Nexus-Document-Source': upload.source,
        },
      });
    }

    const terminalTask = await prisma.applyTask.findFirst({
      where: {
        user_id: user.id,
        job_id: job.id,
        status: { in: ['SUBMITTED_VERIFIED', 'SUBMIT_UNVERIFIED', 'POSSIBLY_COMMITTED'] },
      },
      orderBy: { updated_at: 'desc' },
      select: { id: true },
    });
    const coverAudits = await prisma.applicationArtifactAudit.findMany({
      where: { user_id: user.id, job_id: job.id, kind: 'COVER_LETTER', content: { not: null } },
      orderBy: { created_at: 'desc' },
      take: 20,
    });
    const coverAudit = terminalTask
      ? coverAudits.find((audit) => audit.apply_task_id === terminalTask.id) ?? coverAudits[0]
      : coverAudits[0];
    const application = await prisma.application.findFirst({
      where: { user_id: user.id, job_id: job.id },
      orderBy: { timestamp: 'desc' },
    });
    const coverLetter = coverAudit?.content?.trim() || application?.cover_letter.trim() || '';
    if (!coverLetter) {
      return NextResponse.json({ success: false, error: 'COVER_LETTER_NOT_AVAILABLE' }, { status: 404 });
    }
    const bytes = buildGeneratedCvPdf({
      name: user.name,
      email: user.email,
      cvText: coverLetter,
    });
    const filename = `Nexus-Personligt-brev-${filenamePart(job.title)}.pdf`;
    return new NextResponse(new Uint8Array(bytes), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': attachment(filename),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Nexus-Document-Hash': coverAudit?.content_hash ?? sha256(coverLetter),
        'X-Nexus-Archive': coverAudit ? 'exact-submission-content' : 'current-draft-fallback',
      },
    });
  });
}
