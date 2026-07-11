<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

<!-- BEGIN:openrouter-local-agent-rules -->
# Local agent cost/quality routing

The local Skyvern browser agent (`mac-app/sync-local-integrations.ts`) now picks its OpenRouter model dynamically via `mac-app/openrouter-model-router.ts`.

- It fetches the live OpenRouter model list, filters for **Chinese-provider, vision-capable, tool-capable** models, and chooses the one with the best intelligence-per-dollar score.
- The choice is cached for 24h in `.nexus-local/openrouter-skyvern-model.json` so restarts don't hammer the API.
- Default philosophy: do the job well first, then pick the most price-worthy model. Defaults are `mode=balanced` and `minIntelligence=25`.
- Tune the selection with env vars used by `sync-local-integrations.ts`:
  - `NEXUS_OPENROUTER_MODE` — `economy` | `balanced` | `quality` (default `balanced`; economy = cheapest capable, balanced = best intelligence/$, quality = smartest under the cap).
  - `NEXUS_OPENROUTER_MIN_INTEL` — minimum intelligence floor (default 25; real OpenRouter index when available, otherwise estimated from price + model family).
  - `NEXUS_OPENROUTER_MAX_PRICE` — hard price ceiling in USD per 1M averaged tokens (default 0 = no limit).
- OpenRouter is also registered as an app-wide LLM provider in `lib/providers.ts` and `lib/ai.ts`, with curated cheap/balanced/premium Chinese models — including ultra-cheap Qwen 3.5 9B/Flash.
- `lib/ai-tasks.ts::resolveLlmForUser` now prefers the user's `default_provider` and selects the best-value model per task (cheap for scoring, best-value vision with a quality floor for cover letters when on OpenRouter).
- `lib/ai-tasks.ts::stagehandLlmConfigForUser` feeds the local Stagehand DOM-assist layer the user's cheapest capable key, including OpenRouter via the `deepseek/<upstream-model>` route.
<!-- END:openrouter-local-agent-rules -->
