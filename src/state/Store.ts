/**
 * state/Store.ts
 * Observador minimalista, tipado, sin dependencias.
 * Flujo unidireccional: UI → actions → engine → setState → UI.
 * La UI nunca toca el engine directamente.
 */

import { BinaryEngine } from '../core/engine/BinaryEngine';
import { Validator, ValidationReport } from '../services/Validator';
import { WorkerBridge } from '../services/WorkerBridge';
import { ParsedFile, FieldValue, BinarySchema } from '../core/schema/types';
import { registry, FormatPlugin } from '../plugins/FormatPlugin';

/* ── Store genérico ─────────────────────────────────────────────── */

export type Listener<T> = (state: Readonly<T>, prev: Readonly<T>) => void;
export type Selector<T, R> = (state: Readonly<T>) => R;

export class Store<T extends object> {
  private state: T;
  private listeners = new Set<Listener<T>>();

  constructor(initial: T) {
    this.state = Object.freeze({ ...initial }) as T;
  }

  getState(): Readonly<T> {
    return this.state;
  }

  setState(patch: Partial<T>): void {
    const prev = this.state;
    this.state = Object.freeze({ ...prev, ...patch }) as T;
    for (const fn of this.listeners) {
      try {
        fn(this.state, prev);
      } catch (err) {
        console.error('[Store] listener error:', err);
      }
    }
  }

  subscribe(fn: Listener<T>): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Suscripción con selector: solo notifica si el valor derivado cambia. */
  select<R>(selector: Selector<T, R>, fn: (value: R) => void): () => void {
    let last = selector(this.state);
    fn(last);
    return this.subscribe(state => {
      const next = selector(state);
      if (!Object.is(next, last)) {
        last = next;
        fn(next);
      }
    });
  }
}

/* ── Diff entre dos archivos con el mismo schema ────────────────── */

export interface FieldDiff {
  key: string;
  changed: boolean;
  a: FieldValue;
  b: FieldValue;
}

/* ── Estado de la aplicación ────────────────────────────────────── */

export type AppStatus = 'idle' | 'loading' | 'ready' | 'needs-plugin' | 'error';

export interface AppState {
  status: AppStatus;
  fileName: string | null;
  fileSize: number;
  pluginId: string | null;
  fields: ParsedFile;
  validation: ValidationReport[];
  dirty: boolean;
  error: string | null;
  notice: string | null;
  /** Primeros bytes del buffer para el mapa de bytes. */
  bytesPreview: ReadonlyArray<number>;
  /** Formatos registrados, para selección manual, importación y biblioteca. */
  availablePlugins: ReadonlyArray<{ id: string; name: string }>;
  /** CRC32 del ARCHIVO COMPLETO calculado en el Web Worker (integridad global). */
  fileCrc32: string | null;
  /** Progreso 0..1 del cálculo en worker. */
  workerProgress: number;
  /** Deshacer/rehacer. */
  canUndo: boolean;
  canRedo: boolean;
  /** Comparación con un segundo archivo (mismo schema). */
  compareFileName: string | null;
  compareDiffs: FieldDiff[] | null;
  /** offsets (dentro de bytesPreview) donde el byte difiere del segundo archivo. */
  compareByteDiffOffsets: ReadonlySet<number> | null;
  compareError: string | null;
}

const initialState: AppState = {
  status: 'idle',
  fileName: null,
  fileSize: 0,
  pluginId: null,
  fields: {},
  validation: [],
  dirty: false,
  error: null,
  notice: null,
  bytesPreview: [],
  availablePlugins: [],
  fileCrc32: null,
  workerProgress: 0,
  canUndo: false,
  canRedo: false,
  compareFileName: null,
  compareDiffs: null,
  compareByteDiffOffsets: null,
  compareError: null,
};

export const appStore = new Store<AppState>(initialState);

/* ── Estado interno (no observable) ─────────────────────────────── */

let engine: BinaryEngine | null = null;
let activePlugin: FormatPlugin | null = null;
let currentFile: File | Blob | null = null;
let bridge: WorkerBridge | null = null;

/** Historial de snapshots acotado por pasos y por memoria. */
const MAX_HISTORY = 50;
const MAX_HISTORY_BYTES = 96 * 1024 * 1024;
export const MAX_EDITABLE_FILE_SIZE = 32 * 1024 * 1024;
let editHistory: ArrayBuffer[] = [];
let historyIndex = -1;
let historyBytes = 0;

/** Evita que cargas y hashes antiguos sobrescriban operaciones más recientes. */
let loadGeneration = 0;
let snapshotGeneration = 0;
let crcGeneration = 0;
let crcTimer: ReturnType<typeof setTimeout> | null = null;

/** Inyección del worker desde el bootstrap de la UI (en tests no hay Worker). */
export function attachWorker(workerBridge: WorkerBridge): void {
  bridge?.dispose();
  bridge = workerBridge;
}

const PREVIEW_BYTES = 256;

function buffersEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const av = new Uint8Array(a);
  const bv = new Uint8Array(b);
  for (let i = 0; i < av.length; i++) if (av[i] !== bv[i]) return false;
  return true;
}

function resetHistory(): void {
  editHistory = engine ? [engine.export()] : [];
  historyIndex = editHistory.length - 1;
  historyBytes = editHistory.reduce((sum, item) => sum + item.byteLength, 0);
}

/** Añade un snapshot solo si hay cambios y conserva siempre original + actual. */
function pushHistory(): boolean {
  if (!engine) return false;
  const snapshot = engine.export();
  const current = editHistory[historyIndex];
  if (current && buffersEqual(current, snapshot)) return false;

  const discarded = editHistory.slice(historyIndex + 1);
  historyBytes -= discarded.reduce((sum, item) => sum + item.byteLength, 0);
  editHistory = editHistory.slice(0, historyIndex + 1);
  editHistory.push(snapshot);
  historyBytes += snapshot.byteLength;
  historyIndex = editHistory.length - 1;

  while ((editHistory.length > MAX_HISTORY || historyBytes > MAX_HISTORY_BYTES) && editHistory.length > 2) {
    const [removed] = editHistory.splice(1, 1);
    if (removed) historyBytes -= removed.byteLength;
    historyIndex--;
  }
  return true;
}

async function refreshSnapshot(): Promise<void> {
  if (!engine) return;
  const generation = ++snapshotGeneration;
  const activeEngine = engine;
  const fields = activeEngine.readAll();
  const validation = await Validator.verify(activeEngine);
  if (engine !== activeEngine || generation !== snapshotGeneration) return;
  const end = Math.min(PREVIEW_BYTES, activeEngine.byteLength);
  appStore.setState({
    fields,
    validation,
    dirty: historyIndex > 0,
    bytesPreview: Array.from(activeEngine.readRange(0, end)),
    canUndo: historyIndex > 0,
    canRedo: historyIndex < editHistory.length - 1,
  });
}

function refreshPlugins(): void {
  appStore.setState({
    availablePlugins: registry.list().map(p => ({ id: p.id, name: p.displayName })),
  });
}

function fail(err: unknown): void {
  appStore.setState({
    status: 'error',
    error: err instanceof Error ? err.message : String(err),
    notice: null,
  });
}

/** CRC32 del contenido actualmente editable. Se agrupa para evitar carreras. */
function scheduleFileCrc(file: Blob, delay = 120): void {
  const generation = ++crcGeneration;
  if (crcTimer) clearTimeout(crcTimer);
  appStore.setState({ fileCrc32: null, workerProgress: 0 });
  if (!bridge) return;

  crcTimer = setTimeout(() => {
    bridge!
      .crc32(file, undefined, progress => {
        if (generation === crcGeneration) appStore.setState({ workerProgress: progress });
      })
      .then(crc => {
        if (generation !== crcGeneration) return;
        appStore.setState({
          fileCrc32: crc.toString(16).padStart(8, '0'),
          workerProgress: 1,
        });
      })
      .catch(() => {
        if (generation === crcGeneration) appStore.setState({ fileCrc32: null, workerProgress: 0 });
      });
  }, delay);
}

function scheduleEngineCrc(delay = 120): void {
  if (engine) scheduleFileCrc(engine.exportBlob(), delay);
}

async function mountEngine(file: File | Blob, plugin: FormatPlugin, generation: number): Promise<void> {
  const nextEngine = await BinaryEngine.fromBlob(file, plugin.schema);
  await plugin.afterLoad?.(nextEngine);
  if (generation !== loadGeneration) return;

  engine = nextEngine;
  activePlugin = plugin;
  currentFile = file;
  resetHistory();
  await refreshSnapshot();
  if (generation !== loadGeneration) return;
  appStore.setState({
    status: 'ready',
    pluginId: plugin.id,
    error: null,
    notice: `Archivo cargado con el formato “${plugin.displayName}”.`,
    compareFileName: null,
    compareDiffs: null,
    compareByteDiffOffsets: null,
    compareError: null,
  });
  scheduleEngineCrc(0);
}

/** Compara dos valores de campo (incluye arrays) para el diff. */
function valuesEqual(a: FieldValue, b: FieldValue): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => valuesEqual(v as FieldValue, b[i] as FieldValue));
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  return a === b;
}

/* ── Acciones (única API que la UI puede invocar) ───────────────── */

export const actions = {
  init(): void {
    refreshPlugins();
  },

  async loadFile(file: File): Promise<void> {
    const generation = ++loadGeneration;
    if (file.size > MAX_EDITABLE_FILE_SIZE) {
      engine = null;
      activePlugin = null;
      currentFile = null;
      resetHistory();
      fail(new Error(
        `El archivo ocupa ${file.size} bytes y supera el límite seguro de ${MAX_EDITABLE_FILE_SIZE} bytes. ` +
        'BinForge mantiene el archivo y el historial en memoria para garantizar una exportación íntegra.'
      ));
      appStore.setState({
        fileName: file.name,
        fileSize: file.size,
        pluginId: null,
        fields: {},
        validation: [],
        bytesPreview: [],
        dirty: false,
        canUndo: false,
        canRedo: false,
        fileCrc32: null,
        workerProgress: 0,
        compareFileName: null,
        compareDiffs: null,
        compareByteDiffOffsets: null,
        compareError: null,
      });
      return;
    }

    appStore.setState({
      status: 'loading',
      error: null,
      notice: null,
      fileName: file.name,
      fileSize: file.size,
      fileCrc32: null,
      workerProgress: 0,
      pluginId: null,
      fields: {},
      validation: [],
      bytesPreview: [],
      dirty: false,
      canUndo: false,
      canRedo: false,
      compareFileName: null,
      compareDiffs: null,
      compareByteDiffOffsets: null,
      compareError: null,
    });
    try {
      const plugin = await registry.resolve(file);
      if (generation !== loadGeneration) return;
      if (!plugin) {
        currentFile = file;
        engine = null;
        activePlugin = null;
        resetHistory();
        appStore.setState({
          status: 'needs-plugin',
          fields: {},
          validation: [],
          bytesPreview: [],
          dirty: false,
          canUndo: false,
          canRedo: false,
          error: `Firma no reconocida en '${file.name}'. Selecciona un formato manualmente.`,
          notice: null,
        });
        return;
      }
      await mountEngine(file, plugin, generation);
    } catch (err) {
      if (generation !== loadGeneration) return;
      engine = null;
      activePlugin = null;
      resetHistory();
      fail(err);
    }
  },

  /** Forzar un formato concreto tras una detección fallida. */
  async forcePlugin(pluginId: string): Promise<void> {
    if (!currentFile) return;
    const plugin = registry.get(pluginId);
    if (!plugin) {
      fail(new Error(`Plugin '${pluginId}' no registrado.`));
      return;
    }
    const generation = ++loadGeneration;
    appStore.setState({ status: 'loading', error: null, notice: null });
    try {
      await mountEngine(currentFile, plugin, generation);
    } catch (err) {
      if (generation !== loadGeneration) return;
      engine = null;
      activePlugin = null;
      resetHistory();
      fail(err);
    }
  },

  /**
   * Escribe un campo. NO repara checksums automáticamente: el usuario debe
   * ver el estado real de integridad y decidir reparar (o exportar, que
   * repara siempre). Transparencia antes que magia.
   */
  async setField(key: string, value: FieldValue): Promise<void> {
    if (!engine) return;
    try {
      engine.writeField(key, value);
      pushHistory();
      await refreshSnapshot();
      appStore.setState({ error: null, notice: null });
      scheduleEngineCrc();
    } catch (err) {
      // El buffer queda intacto (writeField valida antes de tocar bytes).
      appStore.setState({
        error: err instanceof Error ? err.message : String(err),
        notice: null,
      });
    }
  },

  /** Recalcula y escribe todos los checksums `computed` del schema. */
  async repair(): Promise<void> {
    if (!engine) return;
    try {
      await Validator.repair(engine);
      const changed = pushHistory();
      await refreshSnapshot();
      appStore.setState({
        error: null,
        notice: changed ? 'Checksums reparados y verificados.' : 'Los checksums ya eran correctos.',
      });
      if (changed) scheduleEngineCrc();
    } catch (err) {
      fail(err);
    }
  },

  /** Deshace la última edición (writeField o repair). */
  async undo(): Promise<void> {
    if (!engine || !activePlugin || historyIndex <= 0) return;
    historyIndex--;
    engine = BinaryEngine.create(editHistory[historyIndex] as ArrayBuffer, activePlugin.schema);
    await refreshSnapshot();
    appStore.setState({ error: null, notice: 'Cambio deshecho.' });
    scheduleEngineCrc();
  },

  /** Rehace la edición previamente deshecha. */
  async redo(): Promise<void> {
    if (!engine || !activePlugin || historyIndex >= editHistory.length - 1) return;
    historyIndex++;
    engine = BinaryEngine.create(editHistory[historyIndex] as ArrayBuffer, activePlugin.schema);
    await refreshSnapshot();
    appStore.setState({ error: null, notice: 'Cambio rehecho.' });
    scheduleEngineCrc();
  },

  /** Exporta el binario. Repara y verifica integridad SIEMPRE antes de entregar. */
  async exportFile(): Promise<Blob | null> {
    if (!engine) return null;
    try {
      await activePlugin?.beforeExport?.(engine);
      await Validator.repair(engine);
      await Validator.assertValid(engine);
      const changed = pushHistory();
      await refreshSnapshot();
      if (changed) scheduleEngineCrc();
      appStore.setState({ error: null, notice: 'Archivo reparado, verificado y preparado para descargar.' });
      return engine.exportBlob();
    } catch (err) {
      fail(err);
      return null;
    }
  },

  /** Serializa el schema activo (para compartir/editar formatos). */
  exportSchema(): string | null {
    if (!activePlugin) return null;
    return JSON.stringify(activePlugin.schema, null, 2);
  },

  /**
   * Importa un schema JSON en runtime y lo registra como formato disponible.
   * Valida la forma mínima antes de registrar.
   */
  registerSchemaFromText(jsonText: string): void {
    try {
      const parsed = JSON.parse(jsonText) as BinarySchema;
      if (parsed && registry.get(parsed.id)) {
        throw new Error(`Ya existe un formato con id '${parsed.id}'.`);
      }
      registry.registerSchemaOnly(parsed, parsed.magic);
      refreshPlugins();
      appStore.setState({
        error: null,
        notice: `Schema “${parsed.name ?? parsed.id}” importado y validado.`,
      });
    } catch (err) {
      appStore.setState({
        error: err instanceof Error ? err.message : String(err),
        notice: null,
      });
    }
  },

  /**
   * Compara el archivo activo con uno segundo, usando EL MISMO schema.
   * Si el segundo archivo no valida contra el schema activo, reporta el
   * error sin tocar el estado del archivo principal.
   */
  async compareWithFile(file: File): Promise<void> {
    if (!engine || !activePlugin) {
      appStore.setState({ compareError: 'Carga primero un archivo principal.' });
      return;
    }
    const baseEngine = engine;
    const plugin = activePlugin;
    try {
      if (file.size > MAX_EDITABLE_FILE_SIZE) {
        throw new Error(`el archivo supera el límite de ${MAX_EDITABLE_FILE_SIZE} bytes`);
      }
      if (plugin.schema.magic) {
        const needed = plugin.schema.magic.offset + plugin.schema.magic.bytes.length;
        const header = new DataView(await file.slice(0, needed).arrayBuffer());
        if (!plugin.detect(header, file.size)) {
          throw new Error(`la firma no coincide con '${plugin.displayName}'`);
        }
      }
      const other = await BinaryEngine.fromBlob(file, plugin.schema);
      if (engine !== baseEngine || activePlugin !== plugin) return;
      const a = baseEngine.readAll();
      const b = other.readAll();
      const diffs: FieldDiff[] = plugin.schema.fields.map(f => ({
        key: f.key,
        a: a[f.key] as FieldValue,
        b: b[f.key] as FieldValue,
        changed: !valuesEqual(a[f.key] as FieldValue, b[f.key] as FieldValue),
      }));

      const end = Math.min(PREVIEW_BYTES, baseEngine.byteLength, other.byteLength);
      const bytesA = baseEngine.readRange(0, end);
      const bytesB = other.readRange(0, end);
      const diffOffsets = new Set<number>();
      for (let i = 0; i < end; i++) {
        if (bytesA[i] !== bytesB[i]) diffOffsets.add(i);
      }

      appStore.setState({
        compareFileName: file.name,
        compareDiffs: diffs,
        compareByteDiffOffsets: diffOffsets,
        compareError: null,
        notice: `Comparación completada con '${file.name}'.`,
      });
    } catch (err) {
      appStore.setState({
        compareFileName: null,
        compareDiffs: null,
        compareByteDiffOffsets: null,
        compareError: err instanceof Error
          ? `'${file.name}' no encaja con el schema activo: ${err.message}`
          : String(err),
      });
    }
  },

  clearCompare(): void {
    appStore.setState({
      compareFileName: null,
      compareDiffs: null,
      compareByteDiffOffsets: null,
      compareError: null,
    });
  },

  reset(): void {
    loadGeneration++;
    snapshotGeneration++;
    crcGeneration++;
    if (crcTimer) clearTimeout(crcTimer);
    crcTimer = null;
    engine = null;
    activePlugin = null;
    currentFile = null;
    editHistory = [];
    historyIndex = -1;
    historyBytes = 0;
    appStore.setState({ ...initialState, availablePlugins: appStore.getState().availablePlugins });
  },
};
