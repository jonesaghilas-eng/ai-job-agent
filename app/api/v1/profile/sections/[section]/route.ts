import { NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import {
  ProfileKind,
  answerValueSchema,
  contactValueSchema,
  coverLetterValueSchema,
  educationValueSchema,
  languageValueSchema,
  personalValueSchema,
  skillValueSchema,
  workValueSchema,
  type ProfileKind as ProfileKindValue,
} from '@/lib/profile';
import { syncCandidateMemory } from '@/lib/profile-memory';

const updateSchema = z.object({
  value: z.unknown(),
  expectedRevision: z.number().int().min(0),
  completed: z.boolean().optional(),
});

type SectionDefinition = {
  kind?: ProfileKindValue;
  collection?: boolean;
  validator?: z.ZodTypeAny;
};

const SECTIONS: Record<string, SectionDefinition> = {
  personal: { kind: ProfileKind.PERSONAL, validator: personalValueSchema },
  contact: { kind: ProfileKind.CONTACT, validator: contactValueSchema },
  education: { kind: ProfileKind.EDUCATION, collection: true, validator: educationValueSchema },
  work: { kind: ProfileKind.WORK, collection: true, validator: workValueSchema },
  skills: { kind: ProfileKind.SKILL, collection: true, validator: skillValueSchema },
  languages: { kind: ProfileKind.LANGUAGE, collection: true, validator: languageValueSchema },
  coverLetters: { kind: ProfileKind.COVER_LETTER, collection: true, validator: coverLetterValueSchema },
  answers: { kind: ProfileKind.ANSWER, collection: true, validator: answerValueSchema },
  identity: {},
  cv_import: {},
  fact_review: {},
  experience: {},
  job_strategy: {},
  voice: {},
  integrations: {},
  budget: {},
};

function jsonValue(value: unknown): Prisma.InputJsonValue | Prisma.NullTypes.JsonNull {
  return value === null || value === undefined ? Prisma.JsonNull : value as Prisma.InputJsonValue;
}

function validateValue(definition: SectionDefinition, value: unknown) {
  if (!definition.validator) return { success: true as const, data: value };
  if (definition.collection) {
    const values = Array.isArray(value) ? value : [];
    const parsed = z.array(definition.validator).safeParse(values);
    return parsed.success
      ? { success: true as const, data: parsed.data }
      : { success: false as const, issues: parsed.error.issues };
  }
  const parsed = definition.validator.safeParse(value);
  return parsed.success
    ? { success: true as const, data: parsed.data }
    : { success: false as const, issues: parsed.error.issues };
}

export async function PUT(request: Request, context: { params: Promise<{ section: string }> }) {
  try {
    const { section } = await context.params;
    const definition = SECTIONS[section];
    if (!definition) return NextResponse.json({ error: 'UNKNOWN_SECTION' }, { status: 404 });
    const body = updateSchema.parse(await request.json());
    const validated = validateValue(definition, body.value);
    if (!validated.success) {
      return NextResponse.json({ error: 'INVALID_SECTION_VALUE', details: validated.issues }, { status: 400 });
    }

    return withUser(async (user) => {
    const result = await prisma.$transaction(async (db) => {
      const state = await db.profileSectionState.findUnique({
        where: { user_id_section: { user_id: user.id, section } },
      });
      const currentRevision = state?.revision ?? 0;
      if (currentRevision !== body.expectedRevision) {
        return { conflict: true as const, currentRevision };
      }

      if (definition.kind) {
        await db.profileNode.deleteMany({ where: { user_id: user.id, kind: definition.kind } });
        const values = definition.collection
          ? validated.data as unknown[]
          : [validated.data];
        if (values.length) {
          await db.profileNode.createMany({
            data: values.map((value) => ({
              user_id: user.id,
              kind: definition.kind!,
              value: jsonValue(value),
              source: 'manual',
            })),
          });
        }
      }

      const revision = currentRevision + 1;
      await db.profileSectionState.upsert({
        where: { user_id_section: { user_id: user.id, section } },
        create: {
          user_id: user.id,
          section,
          revision,
          data: jsonValue(validated.data),
          completed: body.completed ?? false,
        },
        update: {
          revision,
          data: jsonValue(validated.data),
          completed: body.completed ?? state?.completed ?? false,
        },
      });
      if (definition.kind) await syncCandidateMemory(user, db);
      return { conflict: false as const, revision };
    });
    if (result.conflict) {
      return NextResponse.json({
        error: 'REVISION_CONFLICT',
        currentRevision: result.currentRevision,
        message: 'Profilen ändrades i en annan session. Läs om sektionen innan du sparar.',
      }, { status: 409 });
    }
    return NextResponse.json({ success: true, section, revision: result.revision });
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'INVALID_REQUEST', details: error.issues }, { status: 400 });
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : 'PROFILE_WRITE_FAILED' }, { status: 500 });
  }
}

export async function GET(_request: Request, context: { params: Promise<{ section: string }> }) {
  const { section } = await context.params;
  const definition = SECTIONS[section];
  if (!definition) return NextResponse.json({ error: 'UNKNOWN_SECTION' }, { status: 404 });
  return withUser(async (user) => {
  const state = await prisma.profileSectionState.findUnique({
    where: { user_id_section: { user_id: user.id, section } },
  });
  if (state) {
    return NextResponse.json({
      section,
      revision: state.revision,
      completed: state.completed,
      value: state.data,
      updatedAt: state.updated_at,
    });
  }
  if (!definition.kind) {
    return NextResponse.json({ section, revision: 0, completed: false, value: definition.collection ? [] : null });
  }
  const nodes = await prisma.profileNode.findMany({
    where: { user_id: user.id, kind: definition.kind },
    orderBy: { updated_at: 'asc' },
  });
  return NextResponse.json({
    section,
    revision: 0,
    completed: false,
    value: definition.collection ? nodes.map((node) => node.value) : nodes[0]?.value ?? null,
  });
  });
}
