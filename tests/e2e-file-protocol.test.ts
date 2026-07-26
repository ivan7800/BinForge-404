/**
 * tests/e2e-file-protocol.test.ts
 * Test de regresión permanente contra el bug de "pantalla en blanco":
 * abre EL ARTEFACTO DE PRODUCCIÓN REAL (dist/index.html) en Chromium vía
 * file://, exactamente como lo abre el usuario con doble clic. No es un
 * test contra el código fuente — es contra lo que se distribuye.
 *
 * Requiere: `npm run build` ejecutado antes, y Chromium instalado
 * (`npx playwright install chromium`). Se salta automáticamente si falta
 * cualquiera de los dos, en vez de fallar el resto de la suite.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';

const distFile = path.resolve(__dirname, '../dist/index.html');
const distExists = existsSync(distFile);

let chromium: typeof import('playwright-core').chromium | null = null;
try {
  // Import opcional: si Playwright no está instalado, la suite general se salta.
  chromium = (await import('playwright-core')).chromium;
} catch {
  chromium = null;
}

const e2eRequired = process.env.BINFORGE_E2E_REQUIRED === '1';
const canRun = distExists && chromium !== null;
if (e2eRequired && !canRun) {
  throw new Error(!distExists
    ? 'Falta dist/index.html. Ejecuta el build antes del E2E.'
    : 'Playwright/Chromium no está disponible para el E2E obligatorio.');
}

describe.skipIf(!canRun)('build de producción vía file:// (regresión anti-pantalla-en-blanco)', () => {
  let browser: import('playwright-core').Browser | null = null;

  beforeAll(async () => {
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
    try {
      browser = await chromium!.launch(executablePath ? { executablePath } : undefined);
    } catch (err) {
      if (e2eRequired) throw err;
      browser = null;
    }
  });

  afterAll(async () => {
    await browser?.close();
  });

  it('el HTML distribuido no tiene referencias externas (src/href)', async () => {
    if (!browser) return;
    const html = await import('node:fs/promises').then(fs => fs.readFile(distFile, 'utf-8'));
    const externalRefs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
      .map(m => m[1] ?? '')
      .filter(ref => ref !== '' && !ref.startsWith('data:') && !ref.startsWith('#'));
    expect(externalRefs).toEqual([]);
  });

  it('arranca sin pantalla en blanco: fondo oscuro, campos y toolbar visibles, cero errores JS', async () => {
    if (!browser) return;
    const page = await browser.newPage();
    const jsErrors: string[] = [];
    page.on('pageerror', e => jsErrors.push(String(e)));

    await page.goto('file://' + distFile);
    await page.waitForTimeout(600);

    const bg = await page.$eval('body', el => getComputedStyle(el).backgroundColor);
    const inputCount = await page.$$eval('#fields input', els => els.length);
    const toolbarLabels = await page.$$eval('#toolbar button', els => els.map(b => b.textContent));

    expect(jsErrors).toEqual([]);
    expect(bg).not.toBe('rgba(0, 0, 0, 0)'); // no es transparente/sin estilos
    expect(bg).not.toMatch(/255, 255, 255/); // no es fondo blanco por defecto
    expect(inputCount).toBeGreaterThan(0);
    expect(toolbarLabels).toContain('Abrir .bin');

    await page.close();
  });

  it('el checksum corrupto del ejemplo se detecta y se repara con un clic', async () => {
    if (!browser) return;
    const page = await browser.newPage();
    await page.goto('file://' + distFile);
    await page.waitForTimeout(600);

    expect(await page.$$eval('#validation li.bad', els => els.length)).toBeGreaterThan(0);
    await page.click('#validation button:has-text("Reparar checksums")');
    await page.waitForTimeout(300);
    expect(await page.$$eval('#validation li.ok', els => els.length)).toBeGreaterThan(0);
    expect(await page.$$eval('#validation li.bad', els => els.length)).toBe(0);

    await page.close();
  });
});

if (!canRun) {
  describe('build de producción vía file://', () => {
    it.skip(`saltado: ${!distExists ? 'ejecuta "npm run build" primero' : 'Chromium no instalado (npx playwright install chromium)'}`, () => {});
  });
}
