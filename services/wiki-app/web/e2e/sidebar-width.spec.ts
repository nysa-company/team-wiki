import { expect, test } from '@playwright/test';
import { login } from './helpers.ts';

test.beforeEach(({ context }) => login(context));

test('side-a) drag, arrow keys and double-click change the menu width; it is kept and limited', async ({ page }) => {
  await page.goto('/');
  const side = page.getByRole('complementary', { name: 'Barra lateral' });
  const edge = page.getByRole('separator', { name: 'Ajustar el ancho del menú' });
  const width = async () => Math.round((await side.boundingBox())!.width);
  const dragTo = async (x: number) => {
    const b = (await edge.boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, 300); await page.mouse.down(); await page.mouse.move(x, 300, { steps: 5 }); await page.mouse.up();
  };
  await expect(side).toBeVisible();
  expect(await width()).toBe(240);
  await dragTo(340); expect(await width()).toBe(340);
  await page.mouse.move(700, 300); expect(await width()).toBe(340); // released: it no longer follows
  await page.reload(); await expect(side).toBeVisible(); expect(await width()).toBe(340);
  await dragTo(900); expect(await width()).toBe(480);
  await dragTo(20); expect(await width()).toBe(200);
  await edge.focus(); await page.keyboard.press('ArrowRight'); expect(await width()).toBe(216);
  await edge.dblclick(); expect(await width()).toBe(240);
  await page.getByRole('button', { name: 'Cerrar menú' }).click();
  await expect(side).toBeHidden(); await expect(edge).toBeHidden();
});

test('side-b) on a phone the drawer keeps its size and has no handle', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('kw.sideWidth', '480'));
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Abrir menú' }).click();
  const side = page.getByRole('complementary', { name: 'Barra lateral' });
  await expect(side).toBeInViewport();
  expect(Math.round((await side.boundingBox())!.width)).toBe(240);
  await expect(page.getByRole('separator', { name: 'Ajustar el ancho del menú' })).toBeHidden();
});
