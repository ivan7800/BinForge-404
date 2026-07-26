/**
 * core/schema/types.ts
 * Contratos y validación runtime del sistema Schema-Driven.
 * Un BinarySchema es JSON puro: serializable, versionable y cargable en runtime.
 */

export type Endianness = 'little' | 'big';

export type FieldType =
  | 'uint8'  | 'int8'
  | 'uint16' | 'int16'
  | 'uint32' | 'int32'
  | 'uint64' | 'int64'
  | 'float32'| 'float64'
  | 'string' | 'bytes'
  | 'array';

/** Tipos válidos como elemento de un array. No se admiten arrays anidados. */
export type ScalarFieldType = Exclude<FieldType, 'array'>;

export type ComputedKind = 'crc32' | 'sha-256';

export interface SchemaField {
  /** Identificador único dentro del schema. */
  key: string;
  /** Etiqueta legible para la UI. */
  label?: string;
  /** Offset absoluto en bytes desde el inicio del archivo. */
  offset: number;
  type: FieldType;
  /** Obligatorio para 'string' y 'bytes'. Longitud fija en bytes. */
  length?: number;
  /** Solo 'string'. En esta versión únicamente se admite UTF-8. */
  encoding?: 'utf-8';
  /** Override del endianness global del schema. */
  endianness?: Endianness;
  /** Campo calculado por Validator. */
  computed?: ComputedKind;
  /** Rango [inicio, fin) cubierto por el checksum. */
  range?: [number, number];
  /** Marca el campo como solo lectura. */
  readonly?: boolean;
  /** Solo 'array': tipo de cada elemento. */
  itemType?: ScalarFieldType;
  /** Solo arrays de string/bytes: longitud de cada elemento. */
  itemLength?: number;
  /** Solo 'array': número fijo de elementos. */
  count?: number;
}

export interface BinarySchema {
  id: string;
  name?: string;
  version?: string;
  endianness: Endianness;
  /** Tamaño mínimo del archivo. Si se omite se deriva de campos, rangos y firma. */
  minSize?: number;
  /** Firma para detección automática. */
  magic?: { offset: number; bytes: number[] };
  fields: SchemaField[];
}

export type ScalarValue = number | bigint | string | Uint8Array;
export type FieldValue = ScalarValue | ScalarValue[];
export type ParsedFile = Record<string, FieldValue>;

export const TYPE_SIZES: Record<Exclude<ScalarFieldType, 'string' | 'bytes'>, number> = {
  uint8: 1,  int8: 1,
  uint16: 2, int16: 2,
  uint32: 4, int32: 4,
  uint64: 8, int64: 8,
  float32: 4, float64: 8,
};

const FIELD_TYPES = new Set<FieldType>([
  'uint8', 'int8', 'uint16', 'int16', 'uint32', 'int32',
  'uint64', 'int64', 'float32', 'float64', 'string', 'bytes', 'array',
]);
const SCALAR_TYPES = new Set<ScalarFieldType>([...FIELD_TYPES].filter(t => t !== 'array') as ScalarFieldType[]);
const COMPUTED_KINDS = new Set<ComputedKind>(['crc32', 'sha-256']);
const MAX_SCHEMA_FIELDS = 10_000;
const MAX_ARRAY_ITEMS = 1_000_000;
const MAX_MAGIC_BYTES = 256;
const MAX_MAGIC_OFFSET = 4096;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertPositiveInteger(value: unknown, context: string): asserts value is number {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new SchemaError(`${context} debe ser un entero > 0.`);
  }
}

function assertNonNegativeInteger(value: unknown, context: string): asserts value is number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new SchemaError(`${context} debe ser un entero >= 0.`);
  }
}

function scalarByteLength(type: ScalarFieldType, length: number | undefined, context: string): number {
  if (!SCALAR_TYPES.has(type)) {
    throw new SchemaError(`${context}: tipo escalar desconocido '${String(type)}'.`);
  }
  if (type === 'string' || type === 'bytes') {
    assertPositiveInteger(length, `${context}: 'length'/'itemLength'`);
    return length;
  }
  return TYPE_SIZES[type];
}

export function fieldByteLength(field: SchemaField): number {
  if (field.type === 'array') {
    if (!field.itemType || !SCALAR_TYPES.has(field.itemType)) {
      throw new SchemaError(`El campo array '${field.key}' requiere un 'itemType' escalar válido.`);
    }
    assertPositiveInteger(field.count, `Campo array '${field.key}': 'count'`);
    if ((field.count as number) > MAX_ARRAY_ITEMS) {
      throw new SchemaError(`Campo array '${field.key}': 'count' excede ${MAX_ARRAY_ITEMS}.`);
    }
    const itemSize = scalarByteLength(field.itemType, field.itemLength, `Campo array '${field.key}'`);
    const total = itemSize * (field.count as number);
    if (!Number.isSafeInteger(total)) {
      throw new SchemaError(`Campo array '${field.key}': tamaño total fuera de rango seguro.`);
    }
    return total;
  }
  if (!FIELD_TYPES.has(field.type)) {
    throw new SchemaError(`El campo '${field.key}' usa un tipo desconocido '${String(field.type)}'.`);
  }
  return scalarByteLength(field.type, field.length, `El campo '${field.key}'`);
}

export function arrayItemByteLength(field: SchemaField): number {
  if (field.type !== 'array' || !field.itemType) {
    throw new SchemaError(`'${field.key}' no es un campo array válido.`);
  }
  return scalarByteLength(field.itemType, field.itemLength, `Campo array '${field.key}'`);
}

/** Tamaño mínimo real requerido por campos, firma y rangos de checksum. */
export function schemaRequiredSize(schema: BinarySchema): number {
  let required = schema.minSize ?? 0;
  for (const field of schema.fields) {
    required = Math.max(required, field.offset + fieldByteLength(field));
    if (field.range) required = Math.max(required, field.range[1]);
  }
  if (schema.magic) required = Math.max(required, schema.magic.offset + schema.magic.bytes.length);
  return required;
}

/**
 * Valida JSON no confiable antes de registrarlo o aplicarlo a un archivo.
 * Evita offsets fraccionarios, tipos inexistentes, rangos fuera de archivo,
 * checksums incompatibles y schemas capaces de provocar asignaciones absurdas.
 */
export function validateSchemaDefinition(
  candidate: unknown,
  bufferSize?: number
): asserts candidate is BinarySchema {
  if (!isRecord(candidate)) throw new SchemaError('El schema debe ser un objeto JSON.');
  if (typeof candidate.id !== 'string' || candidate.id.trim().length === 0) {
    throw new SchemaError("Se requiere un 'id' no vacío.");
  }
  if (candidate.id.length > 120) throw new SchemaError("El 'id' no puede superar 120 caracteres.");
  if (candidate.name !== undefined && (typeof candidate.name !== 'string' || candidate.name.length > 160)) {
    throw new SchemaError("'name' debe ser texto de hasta 160 caracteres.");
  }
  if (candidate.version !== undefined && (typeof candidate.version !== 'string' || candidate.version.length > 40)) {
    throw new SchemaError("'version' debe ser texto de hasta 40 caracteres.");
  }
  if (candidate.endianness !== 'little' && candidate.endianness !== 'big') {
    throw new SchemaError("'endianness' debe ser 'little' o 'big'.");
  }
  if (!Array.isArray(candidate.fields) || candidate.fields.length === 0) {
    throw new SchemaError(`Schema '${candidate.id}' sin campos.`);
  }
  if (candidate.fields.length > MAX_SCHEMA_FIELDS) {
    throw new SchemaError(`Schema '${candidate.id}' supera ${MAX_SCHEMA_FIELDS} campos.`);
  }
  if (candidate.minSize !== undefined) assertNonNegativeInteger(candidate.minSize, "'minSize'");

  const schema = candidate as unknown as BinarySchema;
  const seen = new Set<string>();
  let required = 0;

  if (schema.magic !== undefined) {
    if (!isRecord(schema.magic)) throw new SchemaError("'magic' debe ser un objeto.");
    assertNonNegativeInteger(schema.magic.offset, "'magic.offset'");
    if (schema.magic.offset > MAX_MAGIC_OFFSET) {
      throw new SchemaError(`'magic.offset' no puede superar ${MAX_MAGIC_OFFSET} bytes.`);
    }
    if (!Array.isArray(schema.magic.bytes) || schema.magic.bytes.length === 0) {
      throw new SchemaError("'magic.bytes' debe contener al menos un byte.");
    }
    if (schema.magic.bytes.length > MAX_MAGIC_BYTES) {
      throw new SchemaError(`'magic.bytes' no puede superar ${MAX_MAGIC_BYTES} bytes.`);
    }
    for (const byte of schema.magic.bytes) {
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
        throw new SchemaError("'magic.bytes' solo admite enteros entre 0 y 255.");
      }
    }
    required = Math.max(required, schema.magic.offset + schema.magic.bytes.length);
  }

  for (const rawField of schema.fields as unknown[]) {
    if (!isRecord(rawField)) throw new SchemaError('Cada campo debe ser un objeto.');
    const field = rawField as unknown as SchemaField;
    if (typeof field.key !== 'string' || field.key.trim().length === 0) {
      throw new SchemaError('Cada campo requiere una clave no vacía.');
    }
    if (field.key.length > 120) throw new SchemaError(`Campo '${field.key}': clave demasiado larga.`);
    if (seen.has(field.key)) throw new SchemaError(`Clave duplicada '${field.key}'.`);
    seen.add(field.key);
    if (field.label !== undefined && (typeof field.label !== 'string' || field.label.length > 160)) {
      throw new SchemaError(`Campo '${field.key}': 'label' debe ser texto de hasta 160 caracteres.`);
    }
    assertNonNegativeInteger(field.offset, `Campo '${field.key}': 'offset'`);
    if (!FIELD_TYPES.has(field.type)) {
      throw new SchemaError(`Campo '${field.key}': tipo desconocido '${String(field.type)}'.`);
    }
    if (field.endianness !== undefined && field.endianness !== 'little' && field.endianness !== 'big') {
      throw new SchemaError(`Campo '${field.key}': endianness inválido.`);
    }
    if (field.encoding !== undefined && (typeof field.encoding !== 'string' || field.encoding.toLowerCase() !== 'utf-8')) {
      throw new SchemaError(`Campo '${field.key}': solo se admite encoding 'utf-8'.`);
    }
    if (field.encoding !== undefined && field.type !== 'string' && !(field.type === 'array' && field.itemType === 'string')) {
      throw new SchemaError(`Campo '${field.key}': 'encoding' solo aplica a strings.`);
    }
    if (field.readonly !== undefined && typeof field.readonly !== 'boolean') {
      throw new SchemaError(`Campo '${field.key}': 'readonly' debe ser booleano.`);
    }

    if (field.type === 'array') {
      if (!field.itemType || !SCALAR_TYPES.has(field.itemType)) {
        throw new SchemaError(`Campo array '${field.key}': 'itemType' inválido.`);
      }
      assertPositiveInteger(field.count, `Campo array '${field.key}': 'count'`);
      if ((field.count as number) > MAX_ARRAY_ITEMS) {
        throw new SchemaError(`Campo array '${field.key}': 'count' excede ${MAX_ARRAY_ITEMS}.`);
      }
      if (field.itemType === 'string' || field.itemType === 'bytes') {
        assertPositiveInteger(field.itemLength, `Campo array '${field.key}': 'itemLength'`);
      } else if (field.itemLength !== undefined) {
        throw new SchemaError(`Campo array '${field.key}': 'itemLength' solo aplica a string/bytes.`);
      }
    } else {
      if ((field.type === 'string' || field.type === 'bytes')) {
        assertPositiveInteger(field.length, `Campo '${field.key}': 'length'`);
      } else if (field.length !== undefined) {
        throw new SchemaError(`Campo '${field.key}': 'length' solo aplica a string/bytes.`);
      }
      if (field.itemType !== undefined || field.itemLength !== undefined || field.count !== undefined) {
        throw new SchemaError(`Campo '${field.key}': propiedades de array en un tipo no-array.`);
      }
    }

    const len = fieldByteLength(field);
    const fieldEnd = field.offset + len;
    if (!Number.isSafeInteger(fieldEnd)) {
      throw new SchemaError(`Campo '${field.key}': offset/tamaño fuera de rango seguro.`);
    }
    required = Math.max(required, fieldEnd);

    if (field.computed !== undefined) {
      if (!COMPUTED_KINDS.has(field.computed)) {
        throw new SchemaError(`Campo '${field.key}': checksum desconocido '${String(field.computed)}'.`);
      }
      if (field.readonly) {
        throw new SchemaError(`Campo '${field.key}': un checksum no debe marcarse readonly; Validator necesita escribirlo.`);
      }
      if (!Array.isArray(field.range) || field.range.length !== 2) {
        throw new SchemaError(`Campo computado '${field.key}' sin rango [inicio, fin).`);
      }
      const [start, end] = field.range;
      assertNonNegativeInteger(start, `Campo '${field.key}': inicio de range`);
      assertNonNegativeInteger(end, `Campo '${field.key}': fin de range`);
      if (start >= end) throw new SchemaError(`Campo '${field.key}': range debe cumplir inicio < fin.`);
      if (start < fieldEnd && end > field.offset) {
        throw new SchemaError(`Campo '${field.key}': su range no puede incluir el propio checksum.`);
      }
      if (field.computed === 'crc32' && field.type !== 'uint32') {
        throw new SchemaError(`Campo '${field.key}': crc32 requiere type 'uint32'.`);
      }
      if (field.computed === 'sha-256' && !(field.type === 'bytes' && field.length === 32)) {
        throw new SchemaError(`Campo '${field.key}': sha-256 requiere type 'bytes' y length 32.`);
      }
      required = Math.max(required, end);
    } else if (field.range !== undefined) {
      throw new SchemaError(`Campo '${field.key}': 'range' solo es válido con 'computed'.`);
    }
  }

  if (schema.minSize !== undefined && schema.minSize < required) {
    throw new SchemaError(`'minSize' (${schema.minSize}) es menor que el tamaño realmente requerido (${required}).`);
  }
  if (bufferSize !== undefined) {
    assertNonNegativeInteger(bufferSize, 'Tamaño de buffer');
    if (bufferSize < required) {
      throw new SchemaError(`Buffer de ${bufferSize} bytes menor que los ${required} requeridos por '${schema.id}'.`);
    }
  }
}

export class SchemaError extends Error {
  constructor(message: string) {
    super(`[SchemaError] ${message}`);
    this.name = 'SchemaError';
  }
}

export class OffsetError extends Error {
  constructor(
    public readonly key: string,
    public readonly offset: number,
    public readonly length: number,
    public readonly bufferSize: number
  ) {
    super(
      `[OffsetError] Campo '${key}': acceso a bytes [${offset}, ${offset + length}) ` +
      `fuera de los límites del buffer (${bufferSize} bytes).`
    );
    this.name = 'OffsetError';
  }
}

export class ChecksumError extends Error {
  constructor(
    public readonly key: string,
    public readonly expected: string,
    public readonly actual: string
  ) {
    super(`[ChecksumError] Campo '${key}': esperado ${expected}, calculado ${actual}.`);
    this.name = 'ChecksumError';
  }
}
