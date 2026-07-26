/**
 * plugins/FormatPlugin.ts
 * Añadir soporte para un nuevo formato .bin = un JSON de schema + (opcional)
 * una clase que implemente esta interfaz para lógica de transformación.
 * Sin lógica extra, basta registrar el schema con `registerSchemaOnly()`.
 */

import { BinarySchema, validateSchemaDefinition } from '../core/schema/types';
import { BinaryEngine } from '../core/engine/BinaryEngine';

export interface FormatPlugin {
  /** Debe coincidir con schema.id. */
  readonly id: string;
  readonly displayName: string;
  readonly schema: BinarySchema;

  /**
   * Detección por firma. Recibe SOLO los primeros N bytes del archivo
   * (headerWindow del registry) — nunca el archivo completo.
   */
  detect(header: DataView, fileSize: number): boolean;

  /** Hook tras cargar: normalizaciones, migraciones de versión, etc. */
  afterLoad?(engine: BinaryEngine): void | Promise<void>;

  /**
   * Hook antes de exportar. El registry ejecuta Validator.repair()
   * DESPUÉS de este hook, así que cualquier byte que toques aquí
   * queda cubierto por el recálculo de checksums.
   */
  beforeExport?(engine: BinaryEngine): void | Promise<void>;
}

/* ── Registro ───────────────────────────────────────────────────── */

export class PluginRegistry {
  private readonly plugins = new Map<string, FormatPlugin>();
  /** Bytes de cabecera que se materializan para detect(). */
  readonly headerWindow = 64;

  register(plugin: FormatPlugin): void {
    validateSchemaDefinition(plugin.schema);
    if (this.plugins.has(plugin.id)) {
      throw new Error(`[PluginRegistry] Plugin duplicado: '${plugin.id}'.`);
    }
    if (plugin.id !== plugin.schema.id) {
      throw new Error(
        `[PluginRegistry] plugin.id ('${plugin.id}') != schema.id ('${plugin.schema.id}').`
      );
    }
    this.plugins.set(plugin.id, plugin);
  }

  /** Atajo: registrar un formato definido únicamente por su schema JSON.
   *  La firma puede venir como argumento o declarada en `schema.magic`. */
  registerSchemaOnly(schema: BinarySchema, magicArg?: { offset: number; bytes: number[] }): void {
    const magic = magicArg ?? schema.magic;
    this.register({
      id: schema.id,
      displayName: schema.name ?? schema.id,
      schema,
      detect(header, fileSize) {
        if (schema.minSize !== undefined && fileSize < schema.minSize) return false;
        if (!magic) return false; // sin firma: solo selección manual
        try {
          return magic.bytes.every(
            (b, i) => header.getUint8(magic.offset + i) === b
          );
        } catch {
          return false;
        }
      },
    });
  }

  get(id: string): FormatPlugin | undefined {
    return this.plugins.get(id);
  }

  /** Vacía el registro. Uso previsto: aislamiento entre tests. */
  clear(): void {
    this.plugins.clear();
  }

  list(): FormatPlugin[] {
    return [...this.plugins.values()];
  }

  /** Detección automática: lee solo la cabecera realmente necesaria. */
  async resolve(blob: Blob): Promise<FormatPlugin | null> {
    const requiredHeader = Math.max(
      this.headerWindow,
      ...[...this.plugins.values()].map(p =>
        p.schema.magic ? p.schema.magic.offset + p.schema.magic.bytes.length : 0
      )
    );
    const headerBuf = await blob
      .slice(0, Math.min(requiredHeader, blob.size))
      .arrayBuffer();
    const header = new DataView(headerBuf);

    for (const plugin of this.plugins.values()) {
      try {
        if (plugin.detect(header, blob.size)) return plugin;
      } catch {
        // Un detect() defectuoso no debe tumbar la detección global.
        continue;
      }
    }
    return null;
  }
}

/** Instancia global de la aplicación. */
export const registry = new PluginRegistry();
