import { describe, it, expect } from 'vitest';
import { crc32, crc32Final, crc32Of, sha256Of, Validator } from '../src/services/Validator';
import { BinaryEngine } from '../src/core/engine/BinaryEngine';
import { BinarySchema, ChecksumError } from '../src/core/schema/types';

describe('crc32', () => {
  it('vector conocido: "123456789" → 0xCBF43926 (estándar IEEE 802.3)', () => {
    const data = new TextEncoder().encode('123456789');
    expect(crc32Of(data)).toBe(0xcbf43926);
  });

  it('cálculo por chunks encadenados === una sola pasada', () => {
    const data = new Uint8Array(10_000).map((_, i) => i % 251);
    const oneShot = crc32Of(data);
    let crc = 0xffffffff;
    for (let i = 0; i < data.length; i += 777) {
      crc = crc32(data.subarray(i, i + 777), crc);
    }
    expect(crc32Final(crc)).toBe(oneShot);
  });
});

describe('sha256', () => {
  it('vector conocido: hash de entrada vacía', async () => {
    const digest = await sha256Of(new Uint8Array(0));
    const hex = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    expect(hex).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

const schema: BinarySchema = {
  id: 'crc-fmt',
  endianness: 'little',
  minSize: 16,
  fields: [
    { key: 'payload', offset: 0, type: 'uint32' },
    { key: 'crc', offset: 12, type: 'uint32', computed: 'crc32', range: [0, 12] },
  ],
};

describe('Validator', () => {
  it('detecta checksum corrupto, repair lo corrige, verify pasa', async () => {
    const e = BinaryEngine.create(new ArrayBuffer(16), schema);
    e.writeField('payload', 1234);
    let reports = await Validator.verify(e);
    expect(reports[0]?.valid).toBe(false);      // checksum aún a 0 → corrupto

    await Validator.repair(e);
    reports = await Validator.verify(e);
    expect(reports[0]?.valid).toBe(true);       // reparado

    e.writeField('payload', 9999);              // nueva modificación...
    reports = await Validator.verify(e);
    expect(reports[0]?.valid).toBe(false);      // ...vuelve a invalidar el CRC
  });

  it('assertValid lanza ChecksumError en estado corrupto', async () => {
    const e = BinaryEngine.create(new ArrayBuffer(16), schema);
    e.writeField('payload', 42);
    await expect(Validator.assertValid(e)).rejects.toThrow(ChecksumError);
    await Validator.repair(e);
    await expect(Validator.assertValid(e)).resolves.toBeUndefined();
  });
});
