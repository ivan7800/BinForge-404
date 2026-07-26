/**
 * core/engine/BinaryEngine.ts
 * Único componente del sistema autorizado a tocar bytes.
 * Lectura/escritura tipada dirigida por schema. Cero conocimiento de UI.
 *
 * Invariantes:
 *  - Todo acceso pasa por assertBounds(): imposible leer/escribir fuera del buffer.
 *  - El buffer interno es una copia privada: el ArrayBuffer original nunca muta.
 *  - export() devuelve una copia: el estado interno no puede corromperse desde fuera.
 */

import {
  BinarySchema,
  SchemaField,
  ScalarFieldType,
  FieldValue,
  ScalarValue,
  ParsedFile,
  fieldByteLength,
  arrayItemByteLength,
  SchemaError,
  OffsetError,
  validateSchemaDefinition,
  schemaRequiredSize,
} from '../schema/types';

export class BinaryEngine {
  private readonly buffer: ArrayBuffer;
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
  private readonly schema: BinarySchema;
  private readonly fieldIndex: Map<string, SchemaField>;
  private dirty = false;

  private constructor(buffer: ArrayBuffer, schema: BinarySchema, copyBuffer: boolean) {
    // create() copia buffers externos; fromBlob() puede tomar propiedad del buffer recién creado.
    this.buffer = copyBuffer ? buffer.slice(0) : buffer;
    this.view = new DataView(this.buffer);
    this.bytes = new Uint8Array(this.buffer);
    this.schema = schema;
    this.fieldIndex = new Map(schema.fields.map(f => [f.key, f]));
  }

  /* ── Fábricas ─────────────────────────────────────────────────── */

  static create(buffer: ArrayBuffer, schema: BinarySchema): BinaryEngine {
    BinaryEngine.assertSchemaFitsBuffer(schema, buffer.byteLength);
    return new BinaryEngine(buffer, schema, true);
  }

  /** Carga desde Blob materializando solo lo necesario. Para archivos donde el
   *  schema cubre una región acotada, usar sliceEnd para no cargar todo en RAM. */
  static async fromBlob(
    blob: Blob,
    schema: BinarySchema,
    sliceEnd?: number
  ): Promise<BinaryEngine> {
    const end = sliceEnd ?? blob.size;
    const buffer = await blob.slice(0, end).arrayBuffer();
    BinaryEngine.assertSchemaFitsBuffer(schema, buffer.byteLength);
    return new BinaryEngine(buffer, schema, false);
  }

  private static assertSchemaFitsBuffer(schema: BinarySchema, bufferSize: number): void {
    validateSchemaDefinition(schema);
    if (schema.minSize !== undefined && bufferSize < schema.minSize) {
      throw new SchemaError(
        `Buffer de ${bufferSize} bytes menor que el mínimo de ${schema.minSize} requerido por '${schema.id}'.`
      );
    }
    for (const field of schema.fields) {
      const length = fieldByteLength(field);
      if (field.offset + length > bufferSize) {
        throw new OffsetError(field.key, field.offset, length, bufferSize);
      }
      if (field.range && field.range[1] > bufferSize) {
        throw new OffsetError(`${field.key}:range`, field.range[0], field.range[1] - field.range[0], bufferSize);
      }
    }
    if (schema.magic && schema.magic.offset + schema.magic.bytes.length > bufferSize) {
      throw new OffsetError('<magic>', schema.magic.offset, schema.magic.bytes.length, bufferSize);
    }
    // Fuerza el cálculo para detectar cualquier overflow futuro en la definición.
    void schemaRequiredSize(schema);
  }

  /* ── Guardas de acceso ────────────────────────────────────────── */

  private assertBounds(field: SchemaField): number {
    const len = fieldByteLength(field);
    if (field.offset < 0 || field.offset + len > this.buffer.byteLength) {
      throw new OffsetError(field.key, field.offset, len, this.buffer.byteLength);
    }
    return len;
  }

  private resolveField(key: string): SchemaField {
    const field = this.fieldIndex.get(key);
    if (!field) {
      throw new SchemaError(`Campo '${key}' no existe en schema '${this.schema.id}'.`);
    }
    return field;
  }

  private isLittle(offset: number, endianness: SchemaField['endianness']): boolean {
    void offset;
    return (endianness ?? this.schema.endianness) === 'little';
  }

  /* ── Primitivas de lectura/escritura reutilizables (escalar + array) ── */

  private readScalarAt(
    offset: number,
    type: ScalarFieldType,
    length: number | undefined,
    le: boolean,
    encoding: string | undefined
  ): ScalarValue {
    switch (type) {
      case 'uint8':   return this.view.getUint8(offset);
      case 'int8':    return this.view.getInt8(offset);
      case 'uint16':  return this.view.getUint16(offset, le);
      case 'int16':   return this.view.getInt16(offset, le);
      case 'uint32':  return this.view.getUint32(offset, le);
      case 'int32':   return this.view.getInt32(offset, le);
      case 'uint64':  return this.view.getBigUint64(offset, le);
      case 'int64':   return this.view.getBigInt64(offset, le);
      case 'float32': return this.view.getFloat32(offset, le);
      case 'float64': return this.view.getFloat64(offset, le);
      case 'bytes':
        return this.bytes.slice(offset, offset + (length as number));
      case 'string': {
        const raw = this.bytes.subarray(offset, offset + (length as number));
        const decoded = new TextDecoder(encoding ?? 'utf-8', { fatal: false }).decode(raw);
        const nul = decoded.indexOf('\0');
        return nul === -1 ? decoded : decoded.slice(0, nul);
      }
    }
  }

  private assertScalarValue(
    type: ScalarFieldType,
    length: number | undefined,
    value: ScalarValue,
    keyForError: string
  ): void {
    const numeric = (min: number, max: number, integer = true): number => {
      if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isInteger(value))) {
        throw new SchemaError(`Campo '${keyForError}': valor numérico inválido (${String(value)}).`);
      }
      if (value < min || value > max) {
        throw new SchemaError(`Campo '${keyForError}': valor ${value} fuera de rango [${min}, ${max}].`);
      }
      return value;
    };

    switch (type) {
      case 'uint8': numeric(0, 0xff); return;
      case 'int8': numeric(-0x80, 0x7f); return;
      case 'uint16': numeric(0, 0xffff); return;
      case 'int16': numeric(-0x8000, 0x7fff); return;
      case 'uint32': numeric(0, 0xffffffff); return;
      case 'int32': numeric(-0x80000000, 0x7fffffff); return;
      case 'float32': numeric(-3.4028234663852886e38, 3.4028234663852886e38, false); return;
      case 'float64': numeric(-Number.MAX_VALUE, Number.MAX_VALUE, false); return;
      case 'uint64': {
        const v = this.asBigInt(keyForError, value);
        if (v < 0n || v > 0xffffffffffffffffn) {
          throw new SchemaError(`Campo '${keyForError}': bigint fuera de rango uint64.`);
        }
        return;
      }
      case 'int64': {
        const v = this.asBigInt(keyForError, value);
        if (v < -0x8000000000000000n || v > 0x7fffffffffffffffn) {
          throw new SchemaError(`Campo '${keyForError}': bigint fuera de rango int64.`);
        }
        return;
      }
      case 'bytes': {
        if (!(value instanceof Uint8Array) || value.byteLength !== length) {
          throw new SchemaError(`Campo '${keyForError}': se esperaba Uint8Array de ${length} bytes.`);
        }
        return;
      }
      case 'string': {
        if (typeof value !== 'string') {
          throw new SchemaError(`Campo '${keyForError}': se esperaba string.`);
        }
        const encoded = new TextEncoder().encode(value);
        if (encoded.byteLength > (length as number)) {
          throw new SchemaError(
            `Campo '${keyForError}': string de ${encoded.byteLength} bytes excede los ${length} disponibles.`
          );
        }
        return;
      }
    }
  }

  private writeScalarAt(
    offset: number,
    type: ScalarFieldType,
    length: number | undefined,
    le: boolean,
    value: ScalarValue,
    keyForError: string
  ): void {
    switch (type) {
      case 'uint8':   this.view.setUint8(offset, value as number); break;
      case 'int8':    this.view.setInt8(offset, value as number); break;
      case 'uint16':  this.view.setUint16(offset, value as number, le); break;
      case 'int16':   this.view.setInt16(offset, value as number, le); break;
      case 'uint32':  this.view.setUint32(offset, value as number, le); break;
      case 'int32':   this.view.setInt32(offset, value as number, le); break;
      case 'uint64':  this.view.setBigUint64(offset, this.asBigInt(keyForError, value), le); break;
      case 'int64':   this.view.setBigInt64(offset, this.asBigInt(keyForError, value), le); break;
      case 'float32': this.view.setFloat32(offset, value as number, le); break;
      case 'float64': this.view.setFloat64(offset, value as number, le); break;
      case 'bytes': this.bytes.set(value as Uint8Array, offset); break;
      case 'string': {
        const encoded = new TextEncoder().encode(value as string);
        this.bytes.fill(0, offset, offset + (length as number));
        this.bytes.set(encoded, offset);
        break;
      }
    }
  }

  /* ── Lectura ──────────────────────────────────────────────────── */

  readField(key: string): FieldValue {
    const field = this.resolveField(key);
    const len = this.assertBounds(field);
    const le = this.isLittle(field.offset, field.endianness);
    const { offset } = field;

    try {
      if (field.type === 'array') {
        const itemType = field.itemType as ScalarFieldType;
        const itemSize = arrayItemByteLength(field);
        const count = field.count as number;
        const out: ScalarValue[] = [];
        for (let i = 0; i < count; i++) {
          out.push(this.readScalarAt(offset + i * itemSize, itemType, field.itemLength, le, field.encoding));
        }
        return out;
      }
      return this.readScalarAt(offset, field.type, field.length, le, field.encoding);
    } catch (err) {
      if (err instanceof OffsetError || err instanceof SchemaError) throw err;
      throw new OffsetError(field.key, offset, len, this.buffer.byteLength);
    }
  }

  readAll(): ParsedFile {
    const out: ParsedFile = {};
    for (const field of this.schema.fields) {
      out[field.key] = this.readField(field.key);
    }
    return out;
  }

  /** Lectura cruda de un rango arbitrario (para el Validator y el diff). */
  readRange(start: number, end: number): Uint8Array {
    if (start < 0 || end > this.buffer.byteLength || start >= end) {
      throw new OffsetError('<range>', start, end - start, this.buffer.byteLength);
    }
    return this.bytes.subarray(start, end);
  }

  /* ── Escritura ────────────────────────────────────────────────── */

  writeField(key: string, value: FieldValue): void {
    const field = this.resolveField(key);
    if (field.readonly) {
      throw new SchemaError(`Campo '${key}' es de solo lectura.`);
    }
    const len = this.assertBounds(field);
    const le = this.isLittle(field.offset, field.endianness);
    const { offset } = field;

    try {
      if (field.type === 'array') {
        const itemType = field.itemType as ScalarFieldType;
        const itemSize = arrayItemByteLength(field);
        const count = field.count as number;
        if (!Array.isArray(value) || value.length !== count) {
          throw new SchemaError(`Campo array '${key}': se esperaban ${count} elementos, recibidos ${Array.isArray(value) ? value.length : 'no-array'}.`);
        }
        // Validación completa antes de tocar un solo byte: escritura atómica.
        for (let i = 0; i < count; i++) {
          this.assertScalarValue(itemType, field.itemLength, value[i] as ScalarValue, `${key}[${i}]`);
        }
        for (let i = 0; i < count; i++) {
          this.writeScalarAt(offset + i * itemSize, itemType, field.itemLength, le, value[i] as ScalarValue, `${key}[${i}]`);
        }
      } else {
        this.assertScalarValue(field.type, field.length, value as ScalarValue, key);
        this.writeScalarAt(offset, field.type, field.length, le, value as ScalarValue, key);
      }
      this.dirty = true;
    } catch (err) {
      if (err instanceof OffsetError || err instanceof SchemaError) throw err;
      throw new OffsetError(key, offset, len, this.buffer.byteLength);
    }
  }

  private asBigInt(key: string, v: ScalarValue): bigint {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
    throw new SchemaError(`Campo '${key}': se esperaba bigint o entero seguro.`);
  }

  /* ── Export ───────────────────────────────────────────────────── */

  get isDirty(): boolean { return this.dirty; }
  get byteLength(): number { return this.buffer.byteLength; }
  get schemaId(): string { return this.schema.id; }
  get schemaRef(): BinarySchema { return this.schema; }

  /** Copia del buffer actual. El estado interno queda protegido. */
  export(): ArrayBuffer {
    return this.buffer.slice(0);
  }

  exportBlob(mime = 'application/octet-stream'): Blob {
    return new Blob([this.export()], { type: mime });
  }
}
