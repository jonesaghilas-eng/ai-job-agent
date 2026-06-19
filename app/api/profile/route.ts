import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { isProviderId, providerFromModel } from '@/lib/ai';

interface Preferences {
  query: string;
  min_score: number;
  locations: string[];
}

function parsePreferences(json: string | null): Preferences {
  const base: Preferences = { query: 'utvecklare', min_score: 0.75, locations: [] };
  if (!json) return base;
  try {
    const parsed = JSON.parse(json);
    return {
      query: typeof parsed.query === 'string' ? parsed.query : base.query,
      min_score: typeof parsed.min_score === 'number' ? parsed.min_score : base.min_score,
      locations: Array.isArray(parsed.locations) ? parsed.locations : base.locations,
    };
  } catch {
    return base;
  }
}

export async function GET() {
  const user = await getCurrentUser();
  return NextResponse.json({
    success: true,
    profile: {
      name: user.name,
      cv_text: user.cv_text,
      default_provider: user.default_provider,
      default_model: user.default_model,
      premium_model: user.premium_model,
      preferences: parsePreferences(user.preferences_json),
    },
  });
}

export async function PUT(req: Request) {
  const user = await getCurrentUser();
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const current = parsePreferences(user.preferences_json);
  const incoming = (body.preferences ?? {}) as Partial<Preferences>;
  const preferences: Preferences = {
    query: typeof incoming.query === 'string' ? incoming.query : current.query,
    min_score:
      typeof incoming.min_score === 'number'
        ? Math.min(1, Math.max(0, incoming.min_score))
        : current.min_score,
    locations: Array.isArray(incoming.locations)
      ? incoming.locations.filter((l): l is string => typeof l === 'string')
      : current.locations,
  };

  // Model fields are optional; only persist valid gateway ids / provider slugs.
  const defaultProvider =
    typeof body.default_provider === 'string' && isProviderId(body.default_provider)
      ? body.default_provider
      : user.default_provider;
  const defaultModel =
    typeof body.default_model === 'string' && providerFromModel(body.default_model)
      ? body.default_model
      : user.default_model;
  const premiumModel =
    typeof body.premium_model === 'string' && providerFromModel(body.premium_model)
      ? body.premium_model
      : user.premium_model;

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : user.name,
      cv_text: typeof body.cv_text === 'string' ? body.cv_text : user.cv_text,
      preferences_json: JSON.stringify(preferences),
      default_provider: defaultProvider,
      default_model: defaultModel,
      premium_model: premiumModel,
    },
  });

  return NextResponse.json({
    success: true,
    profile: {
      name: updated.name,
      cv_text: updated.cv_text,
      default_provider: updated.default_provider,
      default_model: updated.default_model,
      premium_model: updated.premium_model,
      preferences,
    },
  });
}
