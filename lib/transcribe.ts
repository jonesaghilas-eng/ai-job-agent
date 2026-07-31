import { logger } from '@/lib/logger';

export interface TranscribeResult {
  text: string;
  provider: string;
}

/**
 * Voice transcription is disabled in single-user v1. The old implementation
 * sent raw Telegram audio to OpenAI or Gemini outside the approved OpenRouter
 * gateway, without the mission/day budget reservation. Returning null keeps
 * the Telegram handler on its explicit “please answer in text” path.
 */
export async function transcribeVoice(fileId: string): Promise<TranscribeResult | null> {
  logger.info('[transcribe] Voice input blocked by the v1 data and model policy', {
    hasFileId: Boolean(fileId),
  });
  return null;
}
