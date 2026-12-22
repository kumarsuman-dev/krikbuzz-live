import { test, expect } from '@playwright/test';

test('Ask Match sends one request and labels the answer while the scoreboard updates', async ({ page }) => {
  let requests = 0;
  await page.route('**/api/matches/demo/ask', async route => {
    requests++;
    await route.fulfill({ json: { answer: 'Recorded score snapshot.', source: 'ai-generated', snapshotAt: '2026-12-22T12:00:00.000Z' } });
  });
  await page.goto('/demo');
  await expect(page.locator('#score')).not.toHaveText('—');
  await page.locator('#ask-input').fill('What is the current score?');
  await page.locator('#ask-submit').click();
  await expect(page.locator('#ask-answer')).toHaveText('Recorded score snapshot.');
  await expect(page.locator('#ask-snapshot')).toContainText('AI-generated answer · answer snapshot captured at');
  const score = await page.locator('#score').textContent();
  await expect(page.locator('#score')).not.toHaveText(score);
  await expect(page.locator('#ask-answer')).toHaveText('Recorded score snapshot.');
  await expect(page.locator('#ask-snapshot')).toBeVisible();
  expect(requests).toBe(1);
});

test('an older Ask Match response cannot replace a newer answer', async ({ page }) => {
  // Simulate a transport that delivers a response even after cancellation.
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    window.askResponses = [];
    window.fetch = (url, options) => {
      if (url !== '/api/matches/demo/ask') return originalFetch(url, options);
      return new Promise(resolve => window.askResponses.push(answer =>
        resolve(new Response(JSON.stringify({ answer }), {
          headers: { 'content-type': 'application/json' }
        }))));
    };
  });
  await page.goto('/demo');
  await page.locator('#ask-input').fill('First question');
  await page.locator('#ask-submit').click();
  await page.locator('#ask-input').fill('Second question');
  await page.locator('#ask-submit').click();
  await expect.poll(() => page.evaluate(() => window.askResponses.length)).toBe(2);
  await page.evaluate(() => window.askResponses[1]('New answer'));
  await expect(page.locator('#ask-answer')).toHaveText('New answer');
  await page.evaluate(() => window.askResponses[0]('Old answer'));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator('#ask-answer')).toHaveText('New answer');
  await expect(page.locator('#ask-snapshot')).toBeVisible();
});
