import { prisma } from './db';
import { decryptSecret } from './crypto';
import { getBotToken } from './telegram';
import { logger } from '@/lib/logger';

export interface TranscribeResult {
  text: string;
  provider: string;
}

async function findKey(provider: string): Promise<string | null> {
  const key = await prisma.apiKey.findFirst({
    where: { provider, is_active: true },
    orderBy: { updated_at: 'desc' },
    select: { ciphertext: true },
  });
  if (!key) return null;
  try { return decryptSecret(key.ciphertext); } catch { return null; }
}

async function fetchTelegramFileUrl(fileId: string): Promise<string | null> {
  const token = await getBotToken();
  if (!token) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`);
    const data = await res.json().catch(() => null);
    if (!data?.ok || !data.result?.file_path) return null;
    return `https://api.telegram.org/file/bot${token}/${data.result.file_path}`;
  } catch {
    return null;
  }
}

async function downloadBuffer(url: string): Promise<Buffer | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } catch {
    return null;
  }
}

async function transcribeOpenAI(audioBuffer: Buffer, apiKey: string): Promise<string | null> {
  try {
    const form = new FormData();
    form.append('file', new Blob([audioBuffer as unknown as BlobPart], { type: 'audio/ogg' }), 'voice.ogg');
    form.append('model', 'whisper-1');
    form.append('language', 'sv');
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.text) {
      logger.error('[transcribe] OpenAI failed:', { error: data?.error?.message ?? res.status });
      return null;
    }
    return String(data.text).trim();
  } catch (e) {
    logger.error('[transcribe] OpenAI error:', { error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

async function transcribeGemini(audioBuffer: Buffer, apiKey: string): Promise<string | null> {
  try {
    const base64 = audioBuffer.toString('base64');
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-exp:generateContent?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'audio/ogg', data: base64 } },
            { text: 'Transkribera detta röstmeddelande på svenska. Returnera endast texten, inga förklaringar.' },
          ],
        }],
      }),
    });
    const data = await res.json().catch(() => null);
    const text = data?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text).join('').trim();
    if (!text) {
      logger.error('[transcribe] Gemini failed:', { error: data?.error?.message ?? res.status });
      return null;
    }
    return text;
  } catch (e) {
    logger.error('[transcribe] Gemini error:', { error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

export async function transcribeVoice(fileId: string): Promise<TranscribeResult | null> {
  const url = await fetchTelegramFileUrl(fileId);
  if (!url) return null;
  const buffer = await downloadBuffer(url);
  if (!buffer) return null;

  const openaiKey = await findKey('openai');
  if (openaiKey) {
    const text = await transcribeOpenAI(buffer, openaiKey);
    if (text) return { text, provider: 'openai-whisper' };
  }

  const googleKey = await findKey('google');
  if (googleKey) {
    const text = await transcribeGemini(buffer, googleKey);
    if (text) return { text, provider: 'google-gemini' };
  }

  return null;
}
