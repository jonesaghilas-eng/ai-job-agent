import { chromium } from 'playwright';
import { logger } from '@/lib/logger';

interface ApplicationData {
  url: string;
  name: string;
  email: string;
  cvPath: string; // Path to CV PDF
  coverLetter: string;
}

/**
 * EXPERIMENTAL: Browser Automation for Job Applications
 * This module is DISABLED by default. 
 * Serverless functions do not support full Playwright browsers easily.
 * This is intended for local usage or with an external Browserless service.
 */
export async function autoApply(data: ApplicationData): Promise<{ success: boolean; message: string }> {
  logger.info('Starting browser automation for:', { url: data.url });

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    browser = await chromium.launch({ headless: false }); // Set to true in prod
    const page = await browser.newPage();

    await page.goto(data.url, { waitUntil: 'networkidle' });

    // Note: Form fields vary wildly across ATS (Applicant Tracking Systems).
    // This is a generic heuristic-based attempt.
    
    // Fill Name
    const nameInput = page.locator('input[name*="name" i], input[id*="name" i]').first();
    if (await nameInput.isVisible()) {
      await nameInput.fill(data.name);
    }

    // Fill Email
    const emailInput = page.locator('input[type="email"], input[name*="email" i], input[id*="email" i]').first();
    if (await emailInput.isVisible()) {
      await emailInput.fill(data.email);
    }

    // Upload CV
    const fileInput = page.locator('input[type="file"]').first();
    if (await fileInput.isVisible()) {
      await fileInput.setInputFiles(data.cvPath);
    }

    // Fill Cover Letter
    const clInput = page.locator('textarea[name*="cover" i], textarea[name*="letter" i], textarea[name*="message" i]').first();
    if (await clInput.isVisible()) {
      await clInput.fill(data.coverLetter);
    }

    // For safety, we DO NOT click submit by default in this example to prevent accidental spam.
    // Uncomment the following line to actually submit:
    // const submitBtn = page.locator('button[type="submit"], button:has-text("Apply"), button:has-text("Submit")').first();
    // await submitBtn.click();
    
    logger.info('Form filled. Awaiting manual review in browser or uncomment submit to automate.');
    
    await page.waitForTimeout(5000); // Wait to observe the result

    return { success: true, message: "Application automation completed." };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Browser apply failed:', { error: message });
    return { success: false, message: `Failed: ${message}` };
  } finally {
    // Always release the browser, even on error, to avoid leaking instances.
    await browser?.close().catch(() => {});
  }
}
