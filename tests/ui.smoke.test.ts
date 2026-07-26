// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { initApp, buildSampleFile } from '../src/ui/app';
import { actions } from '../src/state/Store';
import { registry } from '../src/plugins/FormatPlugin';

/**
 * Smoke E2E en jsdom: monta la app real contra el DOM real de index.html
 * y verifica que tras cargar un archivo la pantalla NO está en blanco
 * (regresión directa del bug de arranque).
 */

const SKELETON = `
  <main id="app">
    <section id="toolbar"></section>
    <section id="notice" hidden></section>
    <section id="error" hidden></section>
    <section id="plugin-choice" hidden></section>
    <section id="status"></section>
    <section id="fields"></section>
    <section id="validation"></section>
    <section id="compare"></section>
    <section id="hex"></section>
    <section id="library"></section>
  </main>`;

beforeEach(() => {
  registry.clear();
  actions.reset();
  document.body.innerHTML = SKELETON;
});

describe('UI smoke (jsdom)', () => {
  it('monta toolbar con las acciones principales, incluido deshacer/rehacer', () => {
    initApp(document);
    const labels = [...document.querySelectorAll('#toolbar button')].map(b => b.textContent);
    expect(labels).toEqual([
      'Abrir .bin', 'Importar schema', 'Exportar .bin', 'Exportar schema', 'Deshacer', 'Rehacer',
    ]);
    // Recién montada, sin archivo cargado: exportación y historial deshabilitados.
    for (const label of ['Exportar .bin', 'Exportar schema', 'Deshacer', 'Rehacer']) {
      const button = [...document.querySelectorAll('#toolbar button')].find(b => b.textContent === label)!;
      expect(button.hasAttribute('disabled')).toBe(true);
    }
  });

  it('tras cargar el ejemplo: campos renderizados, checksum corrupto visible y botón Reparar', async () => {
    initApp(document);
    await actions.loadFile(buildSampleFile());

    // La pantalla NO está en blanco: hay contenido real en cada panel.
    expect(document.querySelectorAll('#fields input').length).toBeGreaterThan(0);
    expect(document.querySelector('#status')!.textContent).toContain('ejemplo.u404bin');
    expect(document.querySelectorAll('#hex td.byte').length).toBeGreaterThan(0);

    // El ejemplo nace con CRC a 0 → la app lo detecta y ofrece reparación.
    expect(document.querySelector('#validation li.bad')).not.toBeNull();
    const repairBtn = [...document.querySelectorAll('#validation button')]
      .find(b => b.textContent === 'Reparar checksums');
    expect(repairBtn).toBeDefined();

    // Reparar deja la integridad en verde.
    (repairBtn as HTMLButtonElement).click();
    await new Promise(r => setTimeout(r, 20));
    expect(document.querySelector('#validation li.ok')).not.toBeNull();
    expect(document.querySelector('#validation li.bad')).toBeNull();
  });

  it('editar un campo desde el DOM actualiza el estado y marca el CRC como corrupto', async () => {
    initApp(document);
    await actions.loadFile(buildSampleFile());
    await actions.repair();

    const input = document.querySelector<HTMLInputElement>('input[data-key="score"]')!;
    input.value = '999999';
    input.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 20));

    expect(document.querySelector('input[data-key="score"]')!.getAttribute('value')).toBe('999999');
    expect(document.querySelector('#validation li.bad')).not.toBeNull();
  });
});

describe('UI — biblioteca de formatos', () => {
  it('renderiza dos tarjetas y cargar la de highscores muestra un array editable', async () => {
    initApp(document);
    const cards = document.querySelectorAll('#library .library-card');
    expect(cards.length).toBe(2);

    const hscrCard = [...cards].find(c => c.textContent?.includes('Tabla de puntuaciones'))!;
    (hscrCard.querySelector('button') as HTMLButtonElement).click();
    await new Promise(r => setTimeout(r, 20));

    expect(document.querySelector('#status')!.textContent).toContain('tabla.hscr');
    const arrayInputs = document.querySelectorAll('input[data-key="scores"]');
    expect(arrayInputs.length).toBe(10); // count fijo del schema
  });
});

describe('UI — arrays editables', () => {
  it('editar un elemento del array highScores actualiza solo ese índice', async () => {
    initApp(document);
    await actions.loadFile(buildSampleFile());

    const items = document.querySelectorAll('input[data-key="highScores"]');
    expect(items.length).toBe(4);
    (items[1] as HTMLInputElement).value = '77777';
    items[1]!.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 20));

    const updated = document.querySelectorAll('input[data-key="highScores"]');
    expect((updated[0] as HTMLInputElement).getAttribute('value')).toBe('500');   // sin cambios
    expect((updated[1] as HTMLInputElement).getAttribute('value')).toBe('77777'); // editado
    expect((updated[2] as HTMLInputElement).getAttribute('value')).toBe('300');   // sin cambios
  });
});

describe('UI — deshacer/rehacer', () => {
  it('el botón Deshacer se habilita tras editar y revierte el cambio', async () => {
    initApp(document);
    await actions.loadFile(buildSampleFile());

    const undoBtn = [...document.querySelectorAll('#toolbar button')].find(b => b.textContent === 'Deshacer') as HTMLButtonElement;
    expect(undoBtn.hasAttribute('disabled')).toBe(true);

    const scoreInput = document.querySelector<HTMLInputElement>('input[data-key="score"]')!;
    scoreInput.value = '42';
    scoreInput.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 20));

    const undoBtnAfter = [...document.querySelectorAll('#toolbar button')].find(b => b.textContent === 'Deshacer') as HTMLButtonElement;
    expect(undoBtnAfter.hasAttribute('disabled')).toBe(false);
    undoBtnAfter.click();
    await new Promise(r => setTimeout(r, 20));

    expect(document.querySelector('input[data-key="score"]')!.getAttribute('value')).toBe('133700');
  });
});

describe('UI — comparar archivos', () => {
  it('comparar con otro archivo resalta los campos y bytes que difieren', async () => {
    initApp(document);
    await actions.loadFile(buildSampleFile());

    // Construye un segundo archivo de 80 bytes con score distinto.
    const buf = new ArrayBuffer(80);
    new Uint8Array(buf).set([0x55, 0x34, 0x30, 0x34], 0);
    new DataView(buf).setUint32(24, 999999, true);
    const otherFile = new File([buf], 'otro.u404bin');

    // input file oculto está dentro del panel #compare tras el primer render.
    const compareFileInput = document.querySelector<HTMLInputElement>('#compare input[type="file"]')!;
    Object.defineProperty(compareFileInput, 'files', { value: [otherFile], configurable: true });
    compareFileInput.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 20));

    expect(document.querySelector('#compare')!.textContent).toContain('otro.u404bin');
    expect(document.querySelector('tr[data-key="score"]')!.classList.contains('diff-row')).toBe(true);
    expect(document.querySelectorAll('#hex td.byte-diff').length).toBeGreaterThan(0);
  });
});
