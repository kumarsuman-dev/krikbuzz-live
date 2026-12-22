import { test, expect } from '@playwright/test';

test('signup, session restoration, logout and invalid login on demo page', async ({ page }) => {
  await page.goto('/demo');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByLabel('Name').fill('Priya Sharma');
  await page.getByLabel('Email').fill('priya@example.com');
  await page.getByLabel('Password').fill('Password123!');
  await page.locator('#auth-submit').click();

  await expect(page.locator('#account-name')).toHaveText('Priya Sharma');
  await expect(page.locator('#account-role')).toHaveText('fan');
  await expect(page.locator('#prediction-form')).toBeVisible();
  await expect(page.locator('#chat-form')).toBeVisible();

  // Session survives page reload via /api/auth/me.
  await page.reload();
  await expect(page.locator('#account-name')).toHaveText('Priya Sharma');

  // Sign out revokes session and hides authenticated forms.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#account-signed-out')).toBeVisible();
  await expect(page.locator('#prediction-form')).toBeHidden();

  // Invalid login shows readable error.
  await page.getByLabel('Email').fill('priya@example.com');
  await page.getByLabel('Password').fill('WrongPassword!');
  await page.locator('#auth-submit').click();
  await expect(page.locator('#auth-feedback')).toContainText('Invalid email or password');
});

test('authenticated over predictions, duplicate handling and personal history on demo', async ({ page }) => {
  await page.goto('/demo');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByLabel('Name').fill('Arjun Nair');
  await page.getByLabel('Email').fill('arjun@example.com');
  await page.getByLabel('Password').fill('Password123!');
  await page.locator('#auth-submit').click();
  await expect(page.locator('#account-name')).toHaveText('Arjun Nair');

  await expect(page.locator('#prediction-status')).toContainText('Over');
  const selectedOver = await page.locator('#pred-over').inputValue();
  const displayOver = Number(selectedOver) + 1;
  await page.locator('#pred-bucket').selectOption('6-10');
  await page.getByRole('button', { name: 'Submit prediction' }).click();
  await expect(page.locator('#pred-feedback')).toContainText(`Prediction saved for Over ${displayOver}`);
  await expect(page.locator('#my-predictions')).toContainText(`Over ${displayOver} · 6-10`);

  // Duplicate submission for same over shows conflict error.
  await page.locator('#pred-bucket').selectOption('11+');
  await page.getByRole('button', { name: 'Submit prediction' }).click();
  await expect(page.locator('#pred-feedback')).toContainText('Prediction already submitted');
});

test('authenticated chat, moderation rejection and rate limiting on demo', async ({ page }) => {
  await page.goto('/demo');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByLabel('Name').fill('Neha Verma');
  await page.getByLabel('Email').fill('neha@example.com');
  await page.getByLabel('Password').fill('Password123!');
  await page.locator('#auth-submit').click();
  await expect(page.locator('#chat-form')).toBeVisible();

  // Abusive message is rejected with 422 and not added to chat.
  await page.locator('#chat-input').fill('You are an asshole');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('#chat-feedback')).toContainText('Message rejected by moderation');
  await expect(page.locator('#chat')).not.toContainText('asshole');

  // Send 4 valid messages (the rejected message consumed 1 of 5 slots in the 10s window); 6th attempt hits 429.
  for (let i = 1; i <= 4; i++) {
    await page.locator('#chat-input').fill(`Clean cheer ${i}`);
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.locator('#chat')).toContainText(`Neha Verma · Clean cheer ${i}`);
  }
  await page.locator('#chat-input').fill('Sixth attempt');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('#chat-feedback')).toContainText('Too many chat messages');
});

test('protected APIs, fan/admin role separation and mobile responsive account view', async ({ page, request }) => {
  // Unauthenticated protected endpoints return 401.
  expect((await request.get('/api/auth/me')).status()).toBe(401);
  expect((await request.post('/api/matches/demo/predictions', { data: { innings: 1, over: 5, bucket: '0-5' } })).status()).toBe(401);
  expect((await request.post('/api/matches/demo/chat', { data: { text: 'Hi' } })).status()).toBe(401);
  expect((await request.get('/api/admin/users')).status()).toBe(401);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#account');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByLabel('Name').fill('Mobile Fan');
  await page.getByLabel('Email').fill('mobilefan@example.com');
  await page.getByLabel('Password').fill('Password123!');
  await page.locator('#content button[type="submit"]').click();
  await expect(page.getByRole('heading', { name: 'Signed-in profile' })).toBeVisible();
  await expect(page.locator('#admin-btn')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();

  // Fan cannot access admin view.
  await page.goto('/#admin');
  await expect(page.getByRole('heading', { name: 'Access restricted' })).toBeVisible();

  // Sign out and sign in as seeded admin.
  await page.goto('/#account');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByLabel('Email').fill('admin@krikbuzz.test');
  await page.getByLabel('Password').fill('AdminPass!123');
  await page.locator('#content button[type="submit"]').click();
  await expect(page.locator('#admin-btn')).toBeVisible();
  await page.locator('#admin-btn').click();
  await expect(page.getByRole('heading', { name: 'User accounts' })).toBeVisible();
  await expect(page.locator('#content')).toContainText('mobilefan@example.com');
});

test('demo Ask Match answers grounded score questions and refuses unsupported ones', async ({ page }) => {
  await page.goto('/demo');
  await expect(page.getByRole('heading', { name: 'Ask the Match' })).toBeVisible();
  await page.locator('#ask-input').fill('What is the current score?');
  await page.locator('#ask-submit').click();
  await expect(page.locator('#ask-answer')).toContainText('Demo Team 1');

  await page.locator('#ask-input').fill('Who won the 1999 world cup?');
  await page.locator('#ask-submit').click();
  await expect(page.locator('#ask-answer')).toContainText('cannot answer');
});
