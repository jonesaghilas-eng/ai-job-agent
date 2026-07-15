import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const exec = promisify(execFile);

function isLoopback(hostname: string): boolean {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname.toLowerCase());
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

async function tailscaleOrigin(request: Request): Promise<{ origin: string; connected: boolean; detail: string | null }> {
  const configured = process.env.NEXUS_TAILSCALE_URL?.trim().replace(/\/$/, '');
  if (configured) return { origin: configured, connected: true, detail: null };
  try {
    const { stdout } = await exec('tailscale', ['status', '--json'], { timeout: 5000 });
    const status = JSON.parse(stdout) as { Self?: { DNSName?: string; TailscaleIPs?: string[] }; BackendState?: string };
    const dns = status.Self?.DNSName?.replace(/\.$/, '');
    if (dns && status.BackendState === 'Running') return { origin: `https://${dns}`, connected: true, detail: null };
    const ip = status.Self?.TailscaleIPs?.[0];
    if (ip && status.BackendState === 'Running') {
      return {
        origin: new URL(request.url).origin,
        connected: false,
        detail: 'Tailscale Serve med HTTPS krävs innan en mobil enhet kan parkopplas.',
      };
    }
  } catch (error) {
    return { origin: new URL(request.url).origin, connected: false, detail: error instanceof Error ? error.message : 'Tailscale kunde inte läsas' };
  }
  return { origin: new URL(request.url).origin, connected: false, detail: 'Tailscale är inte anslutet' };
}

export async function GET() {
  return withUser(async (user) => {
    const devices = await prisma.devicePairing.findMany({
      where: { user_id: user.id, status: { in: ['PENDING', 'ACTIVE'] } },
      orderBy: { created_at: 'desc' },
      select: { id: true, device_name: true, status: true, expires_at: true, last_seen_at: true, created_at: true },
    });
    return NextResponse.json({ success: true, devices });
  });
}

export async function POST(request: Request) {
  const hostname = new URL(request.url).hostname;
  if (!isLoopback(hostname)) return NextResponse.json({ success: false, error: 'Ny parkoppling måste skapas från Nexus på Macen' }, { status: 403 });
  return withUser(async (user) => {
    const now = new Date();
    await prisma.devicePairing.updateMany({
      where: { user_id: user.id, status: 'PENDING', expires_at: { lt: now } },
      data: { status: 'EXPIRED' },
    });
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    const pairing = await prisma.devicePairing.create({
      data: { user_id: user.id, token_hash: hashToken(token), status: 'PENDING', expires_at: expiresAt },
      select: { id: true },
    });
    const tailscale = await tailscaleOrigin(request);
    return NextResponse.json({
      success: true,
      pairingId: pairing.id,
      pairingUrl: `${tailscale.origin}/pair?token=${encodeURIComponent(token)}`,
      expiresAt,
      tailscale,
    });
  });
}

export async function DELETE(request: Request) {
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return NextResponse.json({ success: false, error: 'Enhets-id saknas' }, { status: 400 });
  return withUser(async (user) => {
    const result = await prisma.devicePairing.updateMany({
      where: { id, user_id: user.id },
      data: { status: 'REVOKED', revoked_at: new Date() },
    });
    return NextResponse.json({ success: true, revoked: result.count });
  });
}
