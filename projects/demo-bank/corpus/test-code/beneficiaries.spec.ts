import { expect, test } from '@playwright/test';

test.describe('Beneficiaries', () => {
  test.describe('Trusted', () => {
    test('TC-11 transfer to a trusted beneficiary skips SCA', async ({ page }) => {
      await page.goto('/transfers/new');
      await page.getByRole('combobox', { name: 'Beneficiary' }).selectOption('Alquiler');
      await page.getByLabel('Amount').fill('100');
      await page.getByRole('button', { name: 'Transfer' }).click();
      await expect(page.getByRole('dialog', { name: 'OTP' })).toHaveCount(0);
    });
  });
});
