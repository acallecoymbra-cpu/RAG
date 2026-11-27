import { expect, test } from '@playwright/test';

/* test('comentado', () => {}) no es un test: está en un comentario. */
test.describe('Login', () => {
  test('TC-1 login correcto', async ({ page }) => {
    await page.goto('/login');
    await page.getByLabel('Usuario').fill('demo');
    await page.getByLabel('Contraseña').fill(process.env.DEMO_PASSWORD ?? 'sin-definir');
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page.getByRole('heading', { name: 'Posición global' })).toBeVisible();
  });

  test('TC-2 contraseña incorrecta', async ({ page }) => {
    await page.goto('/login');
    await page.getByLabel('Usuario').fill('demo');
    await page.getByLabel('Contraseña').fill('incorrecta');
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page.getByRole('alert')).toHaveText('Usuario o contraseña incorrectos');
  });

  test.skip('TC-3 bloqueo tras 5 intentos (pendiente de entorno)', async () => {});
});
