import { describe, it, expect, beforeEach } from 'vitest';
import { appStore, actions } from '../src/state/Store';
import { registry } from '../src/plugins/FormatPlugin';
import { BinarySchema } from '../src/core/schema/types';
import { crc32Of } from '../src/services/Validator';

const schema: BinarySchema = {
  id: 'store-fmt',
  name: 'Formato de test',
  endianness: 'little',
  minSize: 16,
  magic: { offset: 0, bytes: [0xaa, 0xbb] },
  fields: [
    { key: 'magic', offset: 0, type: 'uint16', readonly: true },
    { key: 'score', offset: 4, type: 'uint32' },
    { key: 'crc', offset: 12, type: 'uint32', computed: 'crc32', range: [0, 12] },
  ],
};

function makeFile(withMagic = true): File {
  const buf = new ArrayBuffer(16);
  const bytes = new Uint8Array(buf);
  if (withMagic) bytes.set([0xaa, 0xbb], 0);
  new DataView(buf).setUint32(4, 100, true);
  return new File([buf], 'test.bin');
}

beforeEach(() => {
  registry.clear();
  registry.registerSchemaOnly(schema);
  actions.reset();
  actions.init();
});

describe('Store / actions — flujo end-to-end', () => {
  it('loadFile detecta el formato por firma y parsea', async () => {
    await actions.loadFile(makeFile());
    const s = appStore.getState();
    expect(s.status).toBe('ready');
    expect(s.pluginId).toBe('store-fmt');
    expect(s.fields['score']).toBe(100);
    expect(s.bytesPreview.length).toBe(16);
  });

  it('firma desconocida → needs-plugin, forcePlugin recupera', async () => {
    await actions.loadFile(makeFile(false));
    expect(appStore.getState().status).toBe('needs-plugin');
    await actions.forcePlugin('store-fmt');
    expect(appStore.getState().status).toBe('ready');
    expect(appStore.getState().fields['score']).toBe(100);
  });

  it('setField NO auto-repara: el usuario ve el checksum corrupto', async () => {
    await actions.loadFile(makeFile());
    await actions.setField('score', 555);
    const s = appStore.getState();
    expect(s.fields['score']).toBe(555);
    expect(s.dirty).toBe(true);
    expect(s.validation[0]?.valid).toBe(false);
  });

  it('repair deja la validación en verde', async () => {
    await actions.loadFile(makeFile());
    await actions.setField('score', 555);
    await actions.repair();
    expect(appStore.getState().validation[0]?.valid).toBe(true);
  });

  it('setField con valor inválido reporta error sin corromper estado', async () => {
    await actions.loadFile(makeFile());
    await actions.setField('score', Number.NaN);
    const s = appStore.getState();
    expect(s.error).toMatch(/inválido/);
    expect(s.fields['score']).toBe(100); // intacto
  });

  it('exportFile repara, verifica y entrega un binario con CRC correcto', async () => {
    await actions.loadFile(makeFile());
    await actions.setField('score', 777);
    const blob = await actions.exportFile();
    expect(blob).not.toBeNull();
    const out = new Uint8Array(await blob!.arrayBuffer());
    const storedCrc = new DataView(out.buffer).getUint32(12, true);
    expect(storedCrc).toBe(crc32Of(out.subarray(0, 12)));
    expect(new DataView(out.buffer).getUint32(4, true)).toBe(777);
  });

  it('registerSchemaFromText añade formato en runtime y rechaza schemas inválidos', () => {
    actions.registerSchemaFromText(JSON.stringify({
      id: 'runtime-fmt', endianness: 'little',
      fields: [{ key: 'x', offset: 0, type: 'uint8' }],
    }));
    expect(appStore.getState().availablePlugins.map(p => p.id)).toContain('runtime-fmt');

    actions.registerSchemaFromText('{"id": 42}');
    expect(appStore.getState().error).toMatch(/schemaerror|requiere|id/i);
  });

  it('exportSchema serializa el schema activo', async () => {
    await actions.loadFile(makeFile());
    const json = actions.exportSchema();
    expect(JSON.parse(json!).id).toBe('store-fmt');
  });
});

describe('Store / actions — deshacer/rehacer', () => {
  it('undo revierte la última edición, redo la reaplica', async () => {
    await actions.loadFile(makeFile());
    expect(appStore.getState().canUndo).toBe(false); // recién cargado: nada que deshacer

    await actions.setField('score', 555);
    expect(appStore.getState().fields['score']).toBe(555);
    expect(appStore.getState().canUndo).toBe(true);

    await actions.undo();
    expect(appStore.getState().fields['score']).toBe(100); // valor original
    expect(appStore.getState().dirty).toBe(false);
    expect(appStore.getState().canUndo).toBe(false);
    expect(appStore.getState().canRedo).toBe(true);

    await actions.redo();
    expect(appStore.getState().fields['score']).toBe(555);
    expect(appStore.getState().dirty).toBe(true);
    expect(appStore.getState().canRedo).toBe(false);
  });

  it('undo/redo sin historial no hacen nada (no revientan)', async () => {
    await actions.loadFile(makeFile());
    await actions.undo(); // no hay nada que deshacer
    expect(appStore.getState().fields['score']).toBe(100);
    await actions.redo(); // no hay nada que rehacer
    expect(appStore.getState().fields['score']).toBe(100);
  });

  it('una edición nueva tras deshacer descarta el futuro (comportamiento estándar de editor)', async () => {
    await actions.loadFile(makeFile());
    await actions.setField('score', 111);
    await actions.setField('score', 222);
    await actions.undo(); // vuelve a 111
    expect(appStore.getState().fields['score']).toBe(111);

    await actions.setField('score', 999); // nueva rama: descarta el 222
    expect(appStore.getState().canRedo).toBe(false);
    await actions.undo();
    expect(appStore.getState().fields['score']).toBe(111); // no vuelve a 222
  });

  it('repair también es deshacible', async () => {
    await actions.loadFile(makeFile());
    await actions.setField('score', 777);
    await actions.repair();
    expect(appStore.getState().validation[0]?.valid).toBe(true);
    await actions.undo(); // deshace el repair
    expect(appStore.getState().validation[0]?.valid).toBe(false);
  });
});

describe('Store / actions — comparar archivos', () => {
  it('detecta campos iguales y diferentes entre dos archivos con el mismo schema', async () => {
    await actions.loadFile(makeFile());

    const otherBuf = new ArrayBuffer(16);
    const otherBytes = new Uint8Array(otherBuf);
    otherBytes.set([0xaa, 0xbb], 0);
    new DataView(otherBuf).setUint32(4, 999, true); // score distinto
    const otherFile = new File([otherBuf], 'otro.bin');

    await actions.compareWithFile(otherFile);
    const s = appStore.getState();
    expect(s.compareFileName).toBe('otro.bin');
    expect(s.compareError).toBeNull();

    const scoreDiff = s.compareDiffs?.find(d => d.key === 'score');
    expect(scoreDiff?.changed).toBe(true);
    expect(scoreDiff?.a).toBe(100);
    expect(scoreDiff?.b).toBe(999);

    const magicDiff = s.compareDiffs?.find(d => d.key === 'magic');
    expect(magicDiff?.changed).toBe(false);

    expect(s.compareByteDiffOffsets?.has(4)).toBe(true);  // dentro de 'score'
    expect(s.compareByteDiffOffsets?.has(0)).toBe(false); // magic sin cambios
  });

  it('rechaza comparar con un archivo que no encaja en el schema activo', async () => {
    await actions.loadFile(makeFile());
    const tooSmall = new File([new ArrayBuffer(4)], 'pequeno.bin');
    await actions.compareWithFile(tooSmall);
    expect(appStore.getState().compareError).toMatch(/no encaja/);
    expect(appStore.getState().compareDiffs).toBeNull();
  });

  it('rechaza una firma incorrecta aunque el tamaño sea válido', async () => {
    await actions.loadFile(makeFile());
    const wrongMagic = new File([new ArrayBuffer(16)], 'firma-incorrecta.bin');
    await actions.compareWithFile(wrongMagic);
    expect(appStore.getState().compareError).toMatch(/firma no coincide/i);
    expect(appStore.getState().compareDiffs).toBeNull();
  });

  it('clearCompare limpia el estado de comparación', async () => {
    await actions.loadFile(makeFile());
    await actions.compareWithFile(makeFile());
    expect(appStore.getState().compareFileName).not.toBeNull();
    actions.clearCompare();
    expect(appStore.getState().compareFileName).toBeNull();
    expect(appStore.getState().compareDiffs).toBeNull();
  });
});

describe('Store / actions — deshacer sobre campos array (regresión)', () => {
  it('undo revierte una edición de un campo array', async () => {
    registry.clear();
    registry.registerSchemaOnly({
      id: 'array-undo-fmt', endianness: 'little', minSize: 16,
      magic: { offset: 0, bytes: [0xaa, 0xbb] },
      fields: [
        { key: 'magic', offset: 0, type: 'uint16', readonly: true },
        { key: 'scores', offset: 4, type: 'array', itemType: 'uint32', count: 3 },
      ],
    });
    const buf = new ArrayBuffer(16);
    new Uint8Array(buf).set([0xaa, 0xbb], 0);
    const view = new DataView(buf);
    view.setUint32(4, 1, true);
    view.setUint32(8, 2, true);
    view.setUint32(12, 3, true);

    await actions.loadFile(new File([buf], 'arr.bin'));
    expect(appStore.getState().fields['scores']).toEqual([1, 2, 3]);

    await actions.setField('scores', [1, 999, 3]);
    expect(appStore.getState().fields['scores']).toEqual([1, 999, 3]);
    expect(appStore.getState().canUndo).toBe(true);

    await actions.undo();
    expect(appStore.getState().fields['scores']).toEqual([1, 2, 3]);
  });
});
