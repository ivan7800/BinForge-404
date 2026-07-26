/**
 * src/ui/app.ts
 * UI completa de edición. Solo habla con state/Store (actions + appStore).
 * Exporta initApp() y buildSampleFile() para que los tests puedan montar
 * la aplicación en jsdom y verificar el flujo end-to-end real.
 */

import { registry } from '../plugins/FormatPlugin';
import { appStore, actions, AppState, FieldDiff, MAX_EDITABLE_FILE_SIZE } from '../state/Store';
import { SchemaField, BinarySchema, FieldValue, ScalarValue, fieldByteLength } from '../core/schema/types';
import savegameSchema from '../plugins/schemas/u404-savegame.schema.json';
import highscoresSchema from '../plugins/schemas/u404-highscores.schema.json';

/* ── Bootstrap idempotente ───────────────────────────────────────── */

interface LibraryEntry {
  schema: BinarySchema;
  description: string;
  buildSample: () => File;
}

const cleanupByDocument = new WeakMap<Document, () => void>();

function buildSavegameSample(): File {
  const buf = new ArrayBuffer(80);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  bytes.set([0x55, 0x34, 0x30, 0x34], 0);          // "U404"
  view.setUint16(4, 2, true);
  view.setUint16(6, 0b0001, true);
  bytes.set(new TextEncoder().encode('Ivan'), 8);
  view.setUint32(24, 133700, true);
  view.setBigUint64(28, 3600n, true);
  view.setFloat32(36, 12.5, true);
  view.setFloat32(40, -3.25, true);
  // inventory (16 bytes) queda a 0.
  const scores = [500, 450, 300, 100];
  scores.forEach((v, i) => view.setUint32(60 + i * 4, v, true));
  // El checksum (offset 76) queda a 0 A PROPÓSITO: demuestra la detección
  // de corrupción y el flujo de reparación desde el primer segundo.
  return new File([buf], 'ejemplo.u404bin', { type: 'application/octet-stream' });
}

function buildHighscoresSample(): File {
  const buf = new ArrayBuffer(52);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  bytes.set([0x48, 0x53, 0x43, 0x52], 0); // "HSCR"
  view.setUint16(4, 1, true);
  view.setUint16(6, 6, true); // 6 entradas activas de 10 posibles
  const scores = [9999, 8500, 7200, 6100, 4000, 1500, 0, 0, 0, 0];
  scores.forEach((v, i) => view.setUint32(8 + i * 4, v, true));
  // checksum (offset 48, 4 bytes) queda a 0 A PROPÓSITO: mismo patrón
  // de demostración de corrupción/reparación que el savegame.
  return new File([buf], 'tabla.hscr', { type: 'application/octet-stream' });
}

/** Biblioteca de formatos empaquetados: cada uno con su schema y un archivo
 *  de muestra generado en memoria (nada se descarga de red). */
function buildLibrary(): LibraryEntry[] {
  return [
    {
      schema: savegameSchema as BinarySchema,
      description: 'Savegame con campos escalares + un array de 4 puntuaciones (uint32).',
      buildSample: buildSavegameSample,
    },
    {
      schema: highscoresSchema as BinarySchema,
      description: 'Tabla de 10 puntuaciones — demuestra un array como contenido principal.',
      buildSample: buildHighscoresSample,
    },
  ];
}

export function bootstrap(): void {
  for (const entry of buildLibrary()) {
    if (!registry.get(entry.schema.id)) {
      registry.registerSchemaOnly(entry.schema);
    }
  }
  actions.init();
}

/** Mantiene compatibilidad con los tests existentes (smoke, e2e). */
export function buildSampleFile(): File {
  return buildSavegameSample();
}

/* ── Helpers ─────────────────────────────────────────────────────── */

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Record<string, string> = {},
  text?: string
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

function hexBytes(v: Uint8Array): string {
  return Array.from(v, b => b.toString(16).padStart(2, '0')).join(' ');
}

function parseHexBytes(text: string, expectedLen: number): Uint8Array {
  const clean = text.replace(/[\s,]+/g, '');
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error('Hex inválido: usa pares hexadecimales, p. ej. "aa bb 0c".');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  if (out.length !== expectedLen) {
    throw new Error(`Se esperaban ${expectedLen} bytes, recibidos ${out.length}.`);
  }
  return out;
}

function fmtScalar(type: string, v: ScalarValue): string {
  if (v instanceof Uint8Array) return hexBytes(v);
  if (typeof v === 'bigint') return v.toString();
  void type;
  return String(v);
}

function fmtValue(field: SchemaField, v: FieldValue): string {
  if (Array.isArray(v)) return v.map(x => fmtScalar(field.itemType ?? 'uint8', x)).join(', ');
  return fmtScalar(field.type, v);
}

function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = -1;
  do { value /= 1024; unit++; } while (value >= 1024 && unit < units.length - 1);
  return `${value.toLocaleString('es-ES', { maximumFractionDigits: 1 })} ${units[unit]}`;
}

function inputModeFor(type: string): string {
  if (type === 'float32' || type === 'float64') return 'decimal';
  if (type.startsWith('uint') || type.startsWith('int')) return 'numeric';
  return 'text';
}

function parseScalar(type: string, itemLength: number | undefined, raw: string): ScalarValue {
  switch (type) {
    case 'string': return raw;
    case 'bytes':  return parseHexBytes(raw, itemLength ?? 0);
    case 'uint64':
    case 'int64': {
      try { return BigInt(raw.trim()); }
      catch { throw new Error(`'${raw}' no es un entero de 64 bits válido.`); }
    }
    case 'float32':
    case 'float64': {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(`'${raw}' no es un número válido.`);
      return n;
    }
    default: {
      const n = Number(raw);
      if (!Number.isInteger(n)) throw new Error(`'${raw}' no es un entero válido.`);
      return n;
    }
  }
}

function parseInput(field: SchemaField, raw: string): FieldValue {
  return parseScalar(field.type, field.length, raw);
}

function download(doc: Document, blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = el(doc, 'a', { href: url, download: name });
  doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ── Render ──────────────────────────────────────────────────────── */

function renderStatus(doc: Document, root: HTMLElement, s: Readonly<AppState>): void {
  root.replaceChildren(el(doc, 'h2', {}, 'Estado del archivo'));
  const labels: Record<AppState['status'], string> = {
    idle: 'Sin archivo',
    loading: 'Cargando',
    ready: 'Preparado',
    'needs-plugin': 'Formato requerido',
    error: 'Error',
  };
  const dl = el(doc, 'dl');
  const add = (t: string, dNode: HTMLElement) => {
    dl.appendChild(el(doc, 'dt', {}, t));
    const dd = el(doc, 'dd');
    dd.appendChild(dNode);
    dl.appendChild(dd);
  };
  add('Estado', el(doc, 'span', { class: `tag tag-${s.status}` }, labels[s.status]));
  add('Archivo', el(doc, 'span', {}, s.fileName ? `${s.fileName} · ${humanBytes(s.fileSize)}` : '—'));
  add('Formato', el(doc, 'span', {}, s.pluginId ?? '—'));
  add('Cambios sin guardar', el(doc, 'span', {}, s.dirty ? 'Sí' : 'No'));
  if (s.fileCrc32) {
    add('CRC32 actual', el(doc, 'code', {}, s.fileCrc32));
  } else if (s.workerProgress > 0 && s.workerProgress < 1) {
    add('CRC32 actual', el(doc, 'span', {}, `Calculando… ${Math.round(s.workerProgress * 100)} %`));
  }
  root.appendChild(dl);
}

function renderFields(doc: Document, root: HTMLElement, s: Readonly<AppState>): void {
  root.replaceChildren(el(doc, 'h2', {}, 'Campos'));
  if (s.status !== 'ready') {
    root.appendChild(el(doc, 'p', { class: 'muted' }, 'Carga un archivo para editar sus campos.'));
    return;
  }
  const plugin = registry.get(s.pluginId ?? '');
  if (!plugin) return;

  const diffByKey = new Map((s.compareDiffs ?? []).map(d => [d.key, d]));

  const table = el(doc, 'table', { class: 'fields-table' });
  table.appendChild(el(doc, 'caption', { class: 'sr-only' }, 'Campos editables del archivo binario'));
  const thead = el(doc, 'thead');
  const headRow = el(doc, 'tr');
  headRow.appendChild(el(doc, 'th', { scope: 'col' }, 'Campo'));
  headRow.appendChild(el(doc, 'th', { scope: 'col' }, 'Valor'));
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = el(doc, 'tbody');
  for (const field of plugin.schema.fields) {
    const tr = el(doc, 'tr', { class: 'field-row', 'data-key': field.key });
    const diff = diffByKey.get(field.key);
    if (diff?.changed) tr.classList.add('diff-row');

    const label = field.label ?? field.key;
    const tdKey = el(doc, 'th', { scope: 'row' });
    tdKey.appendChild(el(doc, 'span', { class: 'fkey' }, label));
    const typeLabel = field.type === 'array'
      ? `array[${field.itemType}×${field.count}] @${field.offset}`
      : `${field.type} @${field.offset}`;
    tdKey.appendChild(el(doc, 'span', { class: 'ftype' }, ` ${typeLabel}`));
    if (diff?.changed) tdKey.appendChild(el(doc, 'span', { class: 'diff-badge' }, 'DIFF'));
    tr.appendChild(tdKey);

    const tdVal = el(doc, 'td');
    const value = s.fields[field.key];

    if (field.readonly || field.computed) {
      const span = el(doc, 'code', {}, value === undefined ? '—' : fmtValue(field, value));
      if (field.computed) span.classList.add('computed');
      tdVal.appendChild(span);
    } else if (field.type === 'array') {
      const grid = el(doc, 'div', { class: 'array-grid' });
      const items = Array.isArray(value) ? value : [];
      items.forEach((item, i) => {
        const input = el(doc, 'input', {
          type: 'text',
          value: fmtScalar(field.itemType ?? 'uint8', item),
          'aria-label': `${label} [${i}]`,
          'data-key': field.key,
          'data-index': String(i),
          spellcheck: 'false',
          autocomplete: 'off',
          inputmode: inputModeFor(field.itemType ?? 'uint8'),
        });
        input.addEventListener('change', () => {
          try {
            const parsed = parseScalar(field.itemType ?? 'uint8', field.itemLength, input.value);
            const next = items.slice();
            next[i] = parsed;
            void actions.setField(field.key, next);
          } catch (err) {
            appStore.setState({ error: err instanceof Error ? err.message : String(err) });
          }
        });
        grid.appendChild(input);
      });
      tdVal.appendChild(grid);
    } else {
      const input = el(doc, 'input', {
        type: 'text',
        value: value === undefined ? '' : fmtValue(field, value),
        'aria-label': label,
        'data-key': field.key,
        spellcheck: 'false',
        autocomplete: 'off',
        inputmode: inputModeFor(field.type),
      });
      input.addEventListener('change', () => {
        try {
          void actions.setField(field.key, parseInput(field, input.value));
        } catch (err) {
          appStore.setState({ error: err instanceof Error ? err.message : String(err) });
        }
      });
      tdVal.appendChild(input);
    }

    if (diff && diff.changed && !Array.isArray(diff.b)) {
      tdVal.appendChild(el(doc, 'span', { class: 'diff-other' }, `otro: ${fmtScalar(field.type, diff.b as ScalarValue)}`));
    }

    tr.appendChild(tdVal);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  root.appendChild(table);
}

function renderValidation(doc: Document, root: HTMLElement, s: Readonly<AppState>): void {
  root.replaceChildren(el(doc, 'h2', {}, 'Integridad'));
  if (s.validation.length === 0) {
    root.appendChild(el(doc, 'p', { class: 'muted' }, 'Sin campos de checksum en este formato.'));
    return;
  }
  const ul = el(doc, 'ul');
  let anyBad = false;
  for (const r of s.validation) {
    if (!r.valid) anyBad = true;
    ul.appendChild(el(
      doc, 'li', { class: r.valid ? 'ok' : 'bad' },
      r.valid
        ? `${r.key} (${r.kind}): válido — ${r.actual}`
        : `${r.key} (${r.kind}): CORRUPTO — almacenado ${r.expected}, correcto ${r.actual}`
    ));
  }
  root.appendChild(ul);
  if (anyBad) {
    const btn = el(doc, 'button', { class: 'primary' }, 'Reparar checksums');
    btn.addEventListener('click', () => void actions.repair());
    root.appendChild(btn);
  }
}

interface FieldRange { key: string; start: number; end: number; computed: boolean; parity: number }

function buildFieldRanges(schema: BinarySchema): FieldRange[] {
  return schema.fields.map((f, i) => ({
    key: f.key,
    start: f.offset,
    end: f.offset + fieldByteLength(f),
    computed: !!f.computed,
    parity: i % 2,
  }));
}

function renderByteMap(doc: Document, root: HTMLElement, s: Readonly<AppState>): void {
  root.replaceChildren(el(doc, 'h2', {}, s.compareDiffs ? 'Mapa de bytes (diferencias resaltadas)' : 'Mapa de bytes'));
  if (s.bytesPreview.length === 0) {
    root.appendChild(el(doc, 'p', { class: 'muted' }, '—'));
    return;
  }
  const plugin = registry.get(s.pluginId ?? '');
  const ranges = plugin ? buildFieldRanges(plugin.schema) : [];
  const fieldAt = (offset: number) => ranges.find(r => offset >= r.start && offset < r.end);
  const diffOffsets = s.compareByteDiffOffsets;

  const wrap = el(doc, 'div', { class: 'bytemap-wrap' });
  const table = el(doc, 'table', { class: 'bytemap' });

  const headRow = el(doc, 'tr');
  headRow.appendChild(el(doc, 'th', { class: 'corner' }, '·'));
  for (let c = 0; c < 16; c++) headRow.appendChild(el(doc, 'th', {}, c.toString(16).padStart(2, '0')));
  table.appendChild(headRow);

  for (let off = 0; off < s.bytesPreview.length; off += 16) {
    const row = el(doc, 'tr');
    row.appendChild(el(doc, 'td', { class: 'offset' }, off.toString(16).padStart(4, '0')));
    for (let c = 0; c < 16; c++) {
      const idx = off + c;
      const val = s.bytesPreview[idx];
      const td = el(doc, 'td', { class: 'byte' });
      if (val === undefined) { row.appendChild(td); continue; }
      const hex = val.toString(16).padStart(2, '0');
      td.textContent = hex;
      const field = fieldAt(idx);
      if (field) {
        td.setAttribute('data-field', field.key);
        td.classList.add(field.computed ? 'f-computed' : (field.parity ? 'f-odd' : 'f-even'));
        td.title = field.key;
      } else {
        td.classList.add('unmapped');
        if (val === 0) td.classList.add('zero');
      }
      if (diffOffsets?.has(idx)) {
        td.classList.add('byte-diff');
        td.title = (td.title ? td.title + ' — ' : '') + 'difiere del archivo comparado';
      }
      row.appendChild(td);
    }
    table.appendChild(row);
  }
  wrap.appendChild(table);
  root.appendChild(wrap);

  const legend = el(doc, 'div', { class: 'bytemap-legend' });
  const mkLegendItem = (color: string, label: string) => {
    const span = el(doc, 'span');
    const i = el(doc, 'i');
    i.style.background = color;
    span.appendChild(i);
    span.appendChild(doc.createTextNode(label));
    return span;
  };
  if (ranges.length > 0) {
    legend.appendChild(mkLegendItem('rgba(94,234,212,0.09)', 'campo'));
    legend.appendChild(mkLegendItem('rgba(251,191,36,0.35)', 'checksum calculado'));
    legend.appendChild(mkLegendItem('rgba(255,255,255,0.025)', 'sin mapear'));
  }
  if (diffOffsets) legend.appendChild(mkLegendItem('rgba(251,113,133,0.55)', 'difiere del archivo comparado'));
  if (legend.childNodes.length > 0) root.appendChild(legend);

  // Vínculo cruzado: pasar el ratón por un byte resalta su fila de campo.
  wrap.addEventListener('mousemove', (e) => {
    const target = (e.target as HTMLElement).closest('td.byte[data-field]');
    const key = target?.getAttribute('data-field') ?? null;
    doc.querySelectorAll('tr.field-row').forEach(tr => {
      tr.classList.toggle('linked', tr.getAttribute('data-key') === key);
    });
    doc.querySelectorAll('td.byte.hot').forEach(td => td.classList.remove('hot'));
    if (key) {
      doc.querySelectorAll('td.byte[data-field]').forEach(td => {
        if (td.getAttribute('data-field') === key) td.classList.add('hot');
      });
    }
  });
  wrap.addEventListener('mouseleave', () => {
    doc.querySelectorAll('tr.field-row.linked').forEach(tr => tr.classList.remove('linked'));
    doc.querySelectorAll('td.byte.hot').forEach(td => td.classList.remove('hot'));
  });
}

function renderCompare(doc: Document, root: HTMLElement, s: Readonly<AppState>): void {
  root.replaceChildren(el(doc, 'h2', {}, 'Comparar'));
  if (s.status !== 'ready') {
    root.appendChild(el(doc, 'p', { class: 'muted' }, 'Carga un archivo principal para poder compararlo con otro.'));
    return;
  }

  const compareInput = el(doc, 'input', { type: 'file', hidden: '', 'aria-hidden': 'true' });
  compareInput.addEventListener('change', () => {
    const f = compareInput.files?.[0];
    if (f) void actions.compareWithFile(f);
    compareInput.value = '';
  });
  root.appendChild(compareInput);

  const btnRow = el(doc, 'div', { class: 'compare-actions' });
  const openBtn = el(doc, 'button', {}, 'Comparar con otro archivo…');
  openBtn.addEventListener('click', () => compareInput.click());
  btnRow.appendChild(openBtn);

  if (s.compareFileName) {
    const clearBtn = el(doc, 'button', {}, 'Quitar comparación');
    clearBtn.addEventListener('click', () => actions.clearCompare());
    btnRow.appendChild(clearBtn);
  }
  root.appendChild(btnRow);

  if (s.compareError) {
    root.appendChild(el(doc, 'p', { class: 'err', role: 'alert' }, s.compareError));
    return;
  }
  if (!s.compareDiffs) {
    root.appendChild(el(doc, 'p', { class: 'muted' }, 'Sin comparación activa.'));
    return;
  }

  const changed = s.compareDiffs.filter((d: FieldDiff) => d.changed);
  const summary = el(doc, 'p', { class: 'muted' },
    `${s.fileName} vs. ${s.compareFileName}: ${changed.length} de ${s.compareDiffs.length} campos difieren.`);
  root.appendChild(summary);

  if (changed.length > 0) {
    const ul = el(doc, 'ul');
    for (const d of changed) {
      const aTxt = Array.isArray(d.a) ? `[${d.a.map(v => fmtScalar('', v)).join(', ')}]` : fmtScalar('', d.a as ScalarValue);
      const bTxt = Array.isArray(d.b) ? `[${d.b.map(v => fmtScalar('', v)).join(', ')}]` : fmtScalar('', d.b as ScalarValue);
      ul.appendChild(el(doc, 'li', { class: 'bad' }, `${d.key}: ${aTxt} → ${bTxt}`));
    }
    root.appendChild(ul);
  }
}

function renderLibrary(doc: Document, root: HTMLElement, library: LibraryEntry[]): void {
  root.replaceChildren(el(doc, 'h2', {}, 'Biblioteca de formatos'));
  const grid = el(doc, 'div', { class: 'library-grid' });
  for (const entry of library) {
    const card = el(doc, 'div', { class: 'library-card' });
    card.appendChild(el(doc, 'strong', {}, entry.schema.name ?? entry.schema.id));
    card.appendChild(el(doc, 'p', { class: 'muted' }, entry.description));
    const btn = el(doc, 'button', { type: 'button' }, 'Cargar ejemplo');
    btn.addEventListener('click', () => void actions.loadFile(entry.buildSample()));
    card.appendChild(btn);
    grid.appendChild(card);
  }
  root.appendChild(grid);
}

function renderNotice(doc: Document, root: HTMLElement, s: Readonly<AppState>): void {
  root.replaceChildren();
  if (!s.notice) { root.hidden = true; return; }
  root.hidden = false;
  root.appendChild(el(doc, 'p', { class: 'notice', role: 'status' }, s.notice));
}

function renderError(doc: Document, root: HTMLElement, s: Readonly<AppState>): void {
  root.replaceChildren();
  if (!s.error) { root.hidden = true; return; }
  root.hidden = false;
  root.appendChild(el(doc, 'p', { role: 'alert', class: 'err' }, s.error));
}

function renderPluginChoice(doc: Document, root: HTMLElement, s: Readonly<AppState>): void {
  root.replaceChildren();
  if (s.status !== 'needs-plugin') { root.hidden = true; return; }
  root.hidden = false;
  root.appendChild(el(doc, 'h2', {}, 'Selecciona formato'));
  const select = el(doc, 'select', { 'aria-label': 'Formato a aplicar' });
  for (const p of s.availablePlugins) {
    select.appendChild(el(doc, 'option', { value: p.id }, p.name));
  }
  const btn = el(doc, 'button', { class: 'primary', type: 'button' }, 'Aplicar formato');
  btn.addEventListener('click', () => void actions.forcePlugin(select.value));
  root.appendChild(select);
  root.appendChild(btn);
}

/* ── Montaje ─────────────────────────────────────────────────────── */

export function initApp(doc: Document): void {
  cleanupByDocument.get(doc)?.();
  bootstrap();
  const library = buildLibrary();

  const $toolbar = doc.querySelector<HTMLElement>('#toolbar')!;
  const $notice = doc.querySelector<HTMLElement>('#notice')!;
  const $error = doc.querySelector<HTMLElement>('#error')!;
  const $status = doc.querySelector<HTMLElement>('#status')!;
  const $choice = doc.querySelector<HTMLElement>('#plugin-choice')!;
  const $fields = doc.querySelector<HTMLElement>('#fields')!;
  const $validation = doc.querySelector<HTMLElement>('#validation')!;
  const $compare = doc.querySelector<HTMLElement>('#compare')!;
  const $hex = doc.querySelector<HTMLElement>('#hex')!;
  const $library = doc.querySelector<HTMLElement>('#library')!;

  /* Toolbar */
  const fileInput = el(doc, 'input', { type: 'file', accept: '.bin,.dat,.sav,.hscr,.u404bin,application/octet-stream', hidden: '', 'aria-hidden': 'true' });
  fileInput.addEventListener('change', () => {
    const f = fileInput.files?.[0];
    if (f) void actions.loadFile(f);
    fileInput.value = '';
  });

  const schemaInput = el(doc, 'input', { type: 'file', accept: '.json', hidden: '', 'aria-hidden': 'true' });
  schemaInput.addEventListener('change', async () => {
    const f = schemaInput.files?.[0];
    if (f) actions.registerSchemaFromText(await f.text());
    schemaInput.value = '';
  });

  const mkBtn = (label: string, onClick: () => void, cls = ''): HTMLButtonElement => {
    const attrs: Record<string, string> = { type: 'button' };
    if (cls) attrs.class = cls;
    const b = el(doc, 'button', attrs, label);
    b.addEventListener('click', onClick);
    return b;
  };

  const undoBtn = mkBtn('Deshacer', () => void actions.undo());
  const redoBtn = mkBtn('Rehacer', () => void actions.redo());

  const openBtn = mkBtn('Abrir .bin', () => fileInput.click(), 'primary');
  const importSchemaBtn = mkBtn('Importar schema', () => schemaInput.click());
  const exportBinBtn = mkBtn('Exportar .bin', async () => {
    const blob = await actions.exportFile();
    const name = appStore.getState().fileName ?? 'archivo.bin';
    if (blob) download(doc, blob, name.replace(/(\.[^.]+)?$/, '.editado$1'));
  });
  const exportSchemaBtn = mkBtn('Exportar schema', () => {
    const json = actions.exportSchema();
    if (json) {
      download(doc, new Blob([json], { type: 'application/json' }),
        `${appStore.getState().pluginId ?? 'schema'}.schema.json`);
    }
  });
  const toolbarHint = el(
    doc,
    'p',
    { class: 'toolbar-hint' },
    `También puedes arrastrar un archivo aquí. Límite seguro: ${humanBytes(MAX_EDITABLE_FILE_SIZE)}.`
  );

  $toolbar.replaceChildren(
    fileInput,
    schemaInput,
    openBtn,
    importSchemaBtn,
    exportBinBtn,
    exportSchemaBtn,
    undoBtn,
    redoBtn,
    toolbarHint,
  );

  /* Deshacer/rehacer también por teclado. */
  const onKeyDown = (e: Event) => {
    const ke = e as KeyboardEvent;
    if (!(ke.ctrlKey || ke.metaKey)) return;
    if (ke.key.toLowerCase() === 'z' && !ke.shiftKey) { ke.preventDefault(); void actions.undo(); }
    else if (ke.key.toLowerCase() === 'z' && ke.shiftKey) { ke.preventDefault(); void actions.redo(); }
    else if (ke.key.toLowerCase() === 'y') { ke.preventDefault(); void actions.redo(); }
  };

  /* Drag & drop global */
  const onDragEnter = (e: Event) => {
    e.preventDefault();
    doc.querySelector('#app')?.classList.add('is-dragging');
  };
  const onDragOver = (e: Event) => e.preventDefault();
  const onDragLeave = (e: Event) => {
    if (!(e as DragEvent).relatedTarget) doc.querySelector('#app')?.classList.remove('is-dragging');
  };
  const onDrop = (e: Event) => {
    e.preventDefault();
    doc.querySelector('#app')?.classList.remove('is-dragging');
    const f = (e as DragEvent).dataTransfer?.files?.[0];
    if (f) void actions.loadFile(f);
  };
  doc.addEventListener('keydown', onKeyDown);
  doc.addEventListener('dragenter', onDragEnter);
  doc.addEventListener('dragover', onDragOver);
  doc.addEventListener('dragleave', onDragLeave);
  doc.addEventListener('drop', onDrop);

  renderLibrary(doc, $library, library);

  /* Render reactivo */
  const unsubscribe = appStore.subscribe(state => {
    const safe = (name: string, fn: () => void) => {
      try { fn(); } catch (err) { console.error(`[BinForge] error renderizando '${name}':`, err); }
    };
    safe('notice', () => renderNotice(doc, $notice, state));
    safe('error', () => renderError(doc, $error, state));
    safe('status', () => renderStatus(doc, $status, state));
    safe('plugin-choice', () => renderPluginChoice(doc, $choice, state));
    safe('fields', () => renderFields(doc, $fields, state));
    safe('validation', () => renderValidation(doc, $validation, state));
    safe('compare', () => renderCompare(doc, $compare, state));
    safe('bytemap', () => renderByteMap(doc, $hex, state));
    const ready = state.status === 'ready';
    exportBinBtn.toggleAttribute('disabled', !ready);
    exportSchemaBtn.toggleAttribute('disabled', !ready);
    undoBtn.toggleAttribute('disabled', !state.canUndo);
    redoBtn.toggleAttribute('disabled', !state.canRedo);
  });
  cleanupByDocument.set(doc, () => {
    unsubscribe();
    doc.removeEventListener('keydown', onKeyDown);
    doc.removeEventListener('dragenter', onDragEnter);
    doc.removeEventListener('dragover', onDragOver);
    doc.removeEventListener('dragleave', onDragLeave);
    doc.removeEventListener('drop', onDrop);
  });

  // Primer render con el estado actual.
  appStore.setState({});
}
