import { describe, it, expect } from 'vitest';
import { BinaryEngine } from '../src/core/engine/BinaryEngine';
import { BinarySchema, OffsetError, SchemaError } from '../src/core/schema/types';

const schema: BinarySchema = {
  id: 'test-fmt',
  endianness: 'little',
  minSize: 32,
  fields: [
    { key: 'magic', offset: 0, type: 'uint32', readonly: true },
    { key: 'count', offset: 4, type: 'uint32' },
    { key: 'big', offset: 8, type: 'uint64' },
    { key: 'name', offset: 16, type: 'string', length: 8 },
    { key: 'raw', offset: 24, type: 'bytes', length: 4 },
    { key: 'be16', offset: 28, type: 'uint16', endianness: 'big' },
  ],
};

function buf(size = 32): ArrayBuffer { return new ArrayBuffer(size); }

describe('BinaryEngine', () => {
  it('rechaza buffers menores que minSize', () => {
    expect(() => BinaryEngine.create(buf(16), schema)).toThrow(SchemaError);
  });

  it('rechaza claves duplicadas en el schema', () => {
    const bad: BinarySchema = {
      id: 'dup', endianness: 'little',
      fields: [
        { key: 'x', offset: 0, type: 'uint8' },
        { key: 'x', offset: 1, type: 'uint8' },
      ],
    };
    expect(() => BinaryEngine.create(buf(8), bad)).toThrow(/duplicada/i);
  });

  it('rechaza campos fuera de límites al crear', () => {
    const bad: BinarySchema = {
      id: 'oob', endianness: 'little',
      fields: [{ key: 'x', offset: 30, type: 'uint32' }],
    };
    expect(() => BinaryEngine.create(buf(32), bad)).toThrow(OffsetError);
  });

  it('rechaza enteros fuera de rango sin truncarlos silenciosamente', () => {
    const e = BinaryEngine.create(buf(), schema);
    expect(() => e.writeField('count', -1)).toThrow(/fuera de rango/i);
    expect(() => e.writeField('count', 0x1_0000_0000)).toThrow(/fuera de rango/i);
    expect(e.readField('count')).toBe(0);
  });

  it('roundtrip uint32 little-endian', () => {
    const e = BinaryEngine.create(buf(), schema);
    e.writeField('count', 0xdeadbeef);
    expect(e.readField('count')).toBe(0xdeadbeef);
    const view = new DataView(e.export());
    expect(view.getUint32(4, true)).toBe(0xdeadbeef);
  });

  it('respeta el override de endianness por campo', () => {
    const e = BinaryEngine.create(buf(), schema);
    e.writeField('be16', 0x1234);
    const view = new DataView(e.export());
    expect(view.getUint8(28)).toBe(0x12); // big-endian: byte alto primero
    expect(view.getUint8(29)).toBe(0x34);
  });

  it('roundtrip uint64 con BigInt sin pérdida', () => {
    const e = BinaryEngine.create(buf(), schema);
    const v = 0xffffffffffffn;
    e.writeField('big', v);
    expect(e.readField('big')).toBe(v);
  });

  it('strings: NUL-padding y truncado en lectura', () => {
    const e = BinaryEngine.create(buf(), schema);
    e.writeField('name', 'abc');
    expect(e.readField('name')).toBe('abc');
  });

  it('strings: rechaza escritura que excede length', () => {
    const e = BinaryEngine.create(buf(), schema);
    expect(() => e.writeField('name', 'demasiado-largo')).toThrow(/excede/);
  });

  it('bytes: exige longitud exacta', () => {
    const e = BinaryEngine.create(buf(), schema);
    expect(() => e.writeField('raw', new Uint8Array(3))).toThrow(SchemaError);
    e.writeField('raw', new Uint8Array([1, 2, 3, 4]));
    expect(Array.from(e.readField('raw') as Uint8Array)).toEqual([1, 2, 3, 4]);
  });

  it('bloquea escritura en campos readonly', () => {
    const e = BinaryEngine.create(buf(), schema);
    expect(() => e.writeField('magic', 1)).toThrow(/solo lectura/);
  });

  it('export devuelve una copia aislada del estado interno', () => {
    const e = BinaryEngine.create(buf(), schema);
    e.writeField('count', 7);
    const out = new Uint8Array(e.export());
    out.fill(0xff);
    expect(e.readField('count')).toBe(7); // el engine no se ve afectado
  });

  it('readRange valida límites', () => {
    const e = BinaryEngine.create(buf(), schema);
    expect(() => e.readRange(0, 999)).toThrow(OffsetError);
    expect(e.readRange(0, 4).length).toBe(4);
  });

  it('campo inexistente lanza SchemaError', () => {
    const e = BinaryEngine.create(buf(), schema);
    expect(() => e.readField('nope')).toThrow(SchemaError);
  });
});

describe('BinaryEngine — campos array (conteo fijo)', () => {
  const arraySchema: BinarySchema = {
    id: 'array-fmt',
    endianness: 'little',
    minSize: 24,
    fields: [
      { key: 'scores', offset: 0, type: 'array', itemType: 'uint32', count: 4 }, // 16 bytes
      { key: 'flags', offset: 16, type: 'array', itemType: 'uint8', count: 4 },  // 4 bytes
      { key: 'labels', offset: 20, type: 'array', itemType: 'string', itemLength: 2, count: 2 }, // 4 bytes
    ],
  };

  it('calcula el tamaño de un array como count × tamaño de elemento', () => {
    const e = BinaryEngine.create(new ArrayBuffer(24), arraySchema);
    expect(e.byteLength).toBe(24);
  });

  it('roundtrip de array de uint32', () => {
    const e = BinaryEngine.create(new ArrayBuffer(24), arraySchema);
    e.writeField('scores', [10, 20, 30, 40]);
    expect(e.readField('scores')).toEqual([10, 20, 30, 40]);
  });

  it('roundtrip de array de strings de longitud fija', () => {
    const e = BinaryEngine.create(new ArrayBuffer(24), arraySchema);
    e.writeField('labels', ['ab', 'cd']);
    expect(e.readField('labels')).toEqual(['ab', 'cd']);
  });

  it('rechaza escritura con longitud de array incorrecta', () => {
    const e = BinaryEngine.create(new ArrayBuffer(24), arraySchema);
    expect(() => e.writeField('scores', [1, 2, 3])).toThrow(SchemaError);
    expect(() => e.writeField('scores', [1, 2, 3, 4, 5])).toThrow(SchemaError);
  });

  it('rechaza array sin itemType o sin count válido al crear el engine', () => {
    const bad1: BinarySchema = {
      id: 'bad1', endianness: 'little',
      fields: [{ key: 'x', offset: 0, type: 'array', count: 4 }],
    };
    expect(() => BinaryEngine.create(new ArrayBuffer(16), bad1)).toThrow(/itemType/);

    const bad2: BinarySchema = {
      id: 'bad2', endianness: 'little',
      fields: [{ key: 'x', offset: 0, type: 'array', itemType: 'uint32', count: 0 }],
    };
    expect(() => BinaryEngine.create(new ArrayBuffer(16), bad2)).toThrow(/count/);
  });

  it('un array fuera de límites lanza OffsetError al crear', () => {
    const bad: BinarySchema = {
      id: 'oob-array', endianness: 'little',
      fields: [{ key: 'x', offset: 10, type: 'array', itemType: 'uint32', count: 10 }], // 40 bytes desde offset 10
    };
    expect(() => BinaryEngine.create(new ArrayBuffer(16), bad)).toThrow(OffsetError);
  });

  it('una escritura array inválida es atómica y no deja cambios parciales', () => {
    const e = BinaryEngine.create(new ArrayBuffer(24), arraySchema);
    e.writeField('scores', [10, 20, 30, 40]);
    expect(() => e.writeField('scores', [1, 2, -1, 4])).toThrow(/fuera de rango/i);
    expect(e.readField('scores')).toEqual([10, 20, 30, 40]);
  });

  it('los elementos de un array ocupan offsets contiguos y no se pisan con otros campos', () => {
    const e = BinaryEngine.create(new ArrayBuffer(24), arraySchema);
    e.writeField('scores', [0xaaaaaaaa, 0xbbbbbbbb, 0xcccccccc, 0xdddddddd]);
    e.writeField('flags', [1, 2, 3, 4]);
    // 'flags' empieza en offset 16, justo después de los 16 bytes de 'scores'.
    expect(e.readField('scores')).toEqual([0xaaaaaaaa, 0xbbbbbbbb, 0xcccccccc, 0xdddddddd]);
    expect(e.readField('flags')).toEqual([1, 2, 3, 4]);
  });
});
