import { createHash } from 'node:crypto';
import type { ElementHandle, Page } from 'playwright';
import type { QueueItem } from './types.js';
import type { BrowserActionBroker } from './browser-action-broker.js';
import { pageRoots } from './browser-session.js';
import { canAcceptTerms } from './autonomy-policy.js';
import { acquireHostSideEffectGrant, completeHostSideEffectGrant } from './side-effect-grants.js';

const TERMS = /terms|privacy|gdpr|consent|villkor|integritet|personuppgift|samtycke|policy/i;
const MARKETING = /newsletter|nyhetsbrev|marketing|erbjudanden|kampanj|reklam|offers/i;

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

type TermsBox = {
  handle: ElementHandle<HTMLInputElement>;
  label: string;
  termsUrl: string;
  hasLinkedDocument: boolean;
};

async function boxMetadata(
  box: ElementHandle<HTMLInputElement>,
  currentUrl: string,
): Promise<{ checked: boolean; disabled: boolean; required: boolean; label: string; termsUrl: string; hasLinkedDocument: boolean } | null> {
  return box.evaluate((element, fallbackUrl) => {
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const idLabel = element.id ? text(document.querySelector(`label[for="${CSS.escape(element.id)}"]`)) : '';
    const container = element.closest('label, fieldset, .field, .form-group, .form-field, div');
    const label = [
      idLabel,
      text(element.closest('label')),
      text(container),
      element.getAttribute('aria-label') || '',
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 1000);
    const anchor = container?.querySelector<HTMLAnchorElement>('a[href]');
    const href = anchor?.href || fallbackUrl;
    return {
      checked: element.checked,
      disabled: element.disabled,
      required: element.required || element.getAttribute('aria-required') === 'true',
      label,
      termsUrl: href,
      hasLinkedDocument: Boolean(anchor),
    };
  }, currentUrl).catch(() => null);
}

async function hashTermsDocument(
  page: Page,
  broker: BrowserActionBroker,
  termsUrl: string,
): Promise<string | null> {
  if (await broker.authorizeNetworkRequest(termsUrl) !== 'ALLOW') return null;
  let probe: Page | null = null;
  try {
    // APIRequestContext does not pass through BrowserContext.route(), which
    // would create a second, unguarded DNS/redirect path after the broker
    // approved the URL. Fetch the document in an isolated page so every
    // redirect and subrequest remains subject to the installed network guard.
    probe = await page.context().newPage();
    const response = await probe.goto(termsUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 10_000,
    });
    if (!response || response.url() !== termsUrl) return null;
    if (!response.ok()) return null;
    const declaredLength = Number((await response.allHeaders())['content-length'] ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > 2_000_000) return null;
    const body = await response.body();
    if (body.length === 0 || body.length > 2_000_000) return null;
    return sha256(body);
  } catch {
    return null;
  } finally {
    await probe?.close().catch(() => {});
  }
}

/**
 * Enforce the global marketing prohibition and accept only required portal
 * terms for which a fresh server grant was consumed and locally brokered.
 */
export async function acceptRequiredPortalTerms(args: {
  page: Page;
  item: QueueItem;
  broker: BrowserActionBroker;
  requiredLabels?: string[];
}): Promise<number> {
  const currentUrl = args.page.url();
  const candidates: TermsBox[] = [];
  const requiredLabels = (args.requiredLabels ?? [])
    .map((label) => label.toLowerCase().replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  for (const root of pageRoots(args.page)) {
    const boxes = await root.$$('input[type=checkbox]') as ElementHandle<HTMLInputElement>[];
    for (const box of boxes) {
      const meta = await boxMetadata(box, currentUrl);
      if (!meta || meta.disabled) continue;
      if (MARKETING.test(meta.label)) {
        if (meta.checked) await box.uncheck({ timeout: 3000 }).catch(() => {});
        continue;
      }
      const normalized = meta.label.toLowerCase().replace(/\s+/g, ' ').trim();
      const mappedRequired = requiredLabels.some((label) => normalized.includes(label) || label.includes(normalized));
      if (meta.checked || !TERMS.test(meta.label) || (!meta.required && !mappedRequired)) continue;
      candidates.push({
        handle: box,
        label: meta.label,
        termsUrl: meta.termsUrl,
        hasLinkedDocument: meta.hasLinkedDocument,
      });
    }
  }

  if (!canAcceptTerms(args.item.autonomyPolicy)) return 0;
  const authorized: Array<{ candidate: TermsBox; grant: NonNullable<Awaited<ReturnType<typeof acquireHostSideEffectGrant>>> }> = [];
  for (const candidate of candidates) {
    if (!candidate.hasLinkedDocument) continue;
    let termsUrl: URL;
    try {
      termsUrl = new URL(candidate.termsUrl, currentUrl);
      if (termsUrl.protocol !== 'https:' || termsUrl.origin !== new URL(currentUrl).origin) continue;
    } catch {
      continue;
    }
    const termsDocumentHash = await hashTermsDocument(args.page, args.broker, termsUrl.toString());
    if (!termsDocumentHash) continue;
    const grant = await acquireHostSideEffectGrant({
      item: args.item,
      broker: args.broker,
      currentUrl,
      target: {
        kind: 'TERMS_ACCEPT',
        termsUrl: termsUrl.toString(),
        termsDocumentHash,
      },
    });
    if (!grant) {
      await Promise.all(authorized.map(({ grant: prior }) =>
        completeHostSideEffectGrant({ item: args.item, grant: prior, succeeded: false }),
      ));
      return 0;
    }
    authorized.push({ candidate, grant });
  }

  let accepted = 0;
  for (const { candidate, grant } of authorized) {
    const succeeded = await candidate.handle.check({ timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    await completeHostSideEffectGrant({ item: args.item, grant, succeeded });
    if (succeeded) accepted++;
  }
  return accepted;
}
