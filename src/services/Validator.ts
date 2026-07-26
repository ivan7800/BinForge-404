/**
 * services/Validator.ts
 * Integridad y auditoría. Recalcula los campos marcados como `computed`
 * en el schema y los repara automáticamente antes de cada export.
 *
 * CRC32: implementación propia (tabla precalculada, polinomio IEEE 802.3).
 * SHA-256: crypto.subtle nativo.
 * MD5: excluido deliberadamente — no existe en Web Crypto API por obsoleto.
 *      Si un formato legacy lo exige, se inyecta como HashProvider de plugin.
 */

import { BinaryEngine } from '../core/engine/BinaryEngine';
import { ChecksumError, SchemaError, ComputedKind } from '../core/schema/types';

/* ── CRC32 ──────────────────────────────────────────────────────── */

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** CRC32 de un bloque. Para streaming por chunks, encadenar con `seed`. */
export function crc32(data: Uint8Array, seed = 0xffffffff): number {
  let crc = seed;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i]!;
    const tableEntry = CRC_TABLE[(crc ^ byte) & 0xff]!;
    crc = tableEntry ^ (crc >>> 8);
  }
  return crc >>> 0;
}

export function crc32Final(crc: number): number {
  return (crc ^ 0xffffffff) >>> 0;
}

/** Conveniencia: CRC32 completo de un rango en una pasada. */
export function crc32Of(data: Uint8Array): number {
  return crc32Final(crc32(data));
}

/* ── SHA-256 ────────────────────────────────────────────────────── */

export async function sha256Of(data: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return new Uint8Array(digest);
}

/* ── Proveedores extensibles (para plugins con hashes propios) ──── */

export type HashProvider = (data: Uint8Array) => Promise<Uint8Array | number>;

const providers = new Map<string, HashProvider>();

export function registerHashProvider(kind: string, fn: HashProvider): void {
  providers.set(kind, fn);
}

async function compute(kind: ComputedKind | string, data: Uint8Array): Promise<Uint8Array | number> {
  switch (kind) {
    case 'crc32':   return crc32Of(data);
    case 'sha-256': return sha256Of(data);
    default: {
      const custom = providers.get(kind);
      if (!custom) throw new SchemaError(`HashProvider desconocido: '${kind}'.`);
      return custom(data);
    }
  }
}

/* ── Validator ──────────────────────────────────────────────────── */

export interface ValidationReport {
  key: string;
  kind: string;
  valid: boolean;
  expected: string;
  actual: string;
}

export class Validator {
  /** Verifica todos los campos computados sin modificar el buffer. */
  static async verify(engine: BinaryEngine): Promise<ValidationReport[]> {
    const reports: ValidationReport[] = [];
    for (const field of engine.schemaRef.fields) {
      if (!field.computed || !field.range) continue;
      const [start, end] = field.range;

      const data = engine.readRange(start, end);
      const computed = await compute(field.computed, data);
      const stored = engine.readField(field.key);

      const actual = Validator.hex(computed);
      const expected = Validator.hex(stored as number | bigint | Uint8Array);

      reports.push({
        key: field.key,
        kind: field.computed,
        valid: actual === expected,
        expected,
        actual,
      });
    }
    return reports;
  }

  /** Recalcula y escribe todos los checksums. Llamar SIEMPRE antes de export(). */
  static async repair(engine: BinaryEngine): Promise<void> {
    for (const field of engine.schemaRef.fields) {
      if (!field.computed || !field.range) continue;
      const [start, end] = field.range;

      const data = engine.readRange(start, end);
      const computed = await compute(field.computed, data);

      if (typeof computed === 'number') {
        engine.writeField(field.key, computed);
      } else {
        engine.writeField(field.key, computed);
      }
    }
  }

  /** Verifica y lanza ChecksumError si algo no cuadra (modo estricto). */
  static async assertValid(engine: BinaryEngine): Promise<void> {
    const reports = await Validator.verify(engine);
    const bad = reports.find(r => !r.valid);
    if (bad) throw new ChecksumError(bad.key, bad.expected, bad.actual);
  }

  private static hex(v: number | bigint | Uint8Array | string): string {
    if (typeof v === 'number') return v.toString(16).padStart(8, '0');
    if (typeof v === 'bigint') return v.toString(16).padStart(16, '0');
    if (v instanceof Uint8Array) {
      return Array.from(v, b => b.toString(16).padStart(2, '0')).join('');
    }
    return String(v);
  }
}
