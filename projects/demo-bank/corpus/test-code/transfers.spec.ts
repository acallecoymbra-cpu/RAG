import { expect, test } from '@playwright/test';

import { TransferPage } from '../pages/transfer-page';

test.describe('Transferencias', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/transfers/new');
  });

  // TC-45: transferencia a terceros exitosa
  test('TC-45 transferencia a terceros exitosa @smoke', async ({ page }) => {
    const transfer = new TransferPage(page);
    await transfer.fill({ iban: 'ES65 2100 0418 0045 0200 0513', amount: '150,00', concept: 'Cena' });
    await transfer.confirmWithOtp('123456');
    await expect(page.getByRole('status')).toHaveText('Transferencia realizada');
  });

  test('TC-13 rechaza importes por encima del límite diario', { tag: ['@regression'] }, async ({ page }) => {
    const transfer = new TransferPage(page);
    await transfer.fill({ iban: 'ES65 2100 0418 0045 0200 0513', amount: '6.000,01', concept: 'Pago (grande)' });
    await expect(page.getByRole('alert')).toHaveText('Has superado el límite diario de transferencias');
  });

  test.describe('Doble clic (Bug #231)', () => {
    test('TC-31 un doble clic crea una sola transferencia', async ({ page }) => {
      const transfer = new TransferPage(page);
      await transfer.fill({ iban: 'ES65 2100 0418 0045 0200 0513', amount: '10,00', concept: 'test("falso")' });
      await transfer.submitButton().dblclick();
      await expect(transfer.submitButton()).toBeDisabled();
      await expect(page.getByTestId('transfer-list').getByRole('listitem')).toHaveCount(1);
    });
  });
});
