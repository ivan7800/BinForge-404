/**
 * src/workers/binary.worker.js
 * Plain JS, sin imports. Motivo: se embebe como texto (?raw) y se
 * instancia vía Blob URL, para que el Worker funcione también cuando la
 * app se abre con doble clic (file://), donde los Worker de tipo módulo
 * con imports externos no cargan. Duplica el cálculo de CRC32 en ~15
 * líneas — precio pequeño por evitar una dependencia de red/disco en
 * runtime. Cubierto indirectamente por los tests de crc32 en Validator
 * (mismo algoritmo, mismos vectores).
 *
 * Procesa el Blob por chunks de 4 MB vía Blob.slice y emite progreso.
 * El editor aplica además un límite de 32 MiB porque conserva snapshots
 * completos para deshacer y exportar sin pérdida.
 */

const CHUNK_SIZE = 4 * 1024 * 1024;

const CRC_TABLE = (() => {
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

function crc32(data, seed) {
  let crc = seed;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return crc >>> 0;
}

async function* chunks(blob, start, end) {
  for (let offset = start; offset < end; offset += CHUNK_SIZE) {
    const slice = blob.slice(offset, Math.min(offset + CHUNK_SIZE, end));
    yield new Uint8Array(await slice.arrayBuffer());
  }
}

self.onmessage = async (ev) => {
  const req = ev.data;
  try {
    if (!req || typeof req !== 'object' || !Number.isInteger(req.id)) {
      throw new Error('Solicitud de worker inválida.');
    }
    if (!(req.blob instanceof Blob)) throw new Error('La operación requiere un Blob válido.');
    const start = req.start ?? 0;
    const end = req.end ?? req.blob.size;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end > req.blob.size) {
      throw new Error(`Rango inválido [${start}, ${end}) para Blob de ${req.blob.size} bytes.`);
    }
    const total = end - start;

    if (req.op === 'crc32') {
      let crc = 0xffffffff;
      let done = 0;
      for await (const chunk of chunks(req.blob, start, end)) {
        crc = crc32(chunk, crc);
        done += chunk.byteLength;
        self.postMessage({ id: req.id, progress: total ? done / total : 1 });
      }
      self.postMessage({ id: req.id, ok: true, result: (crc ^ 0xffffffff) >>> 0 });
      return;
    }

    if (req.op === 'sha256') {
      const buf = await req.blob.slice(start, end).arrayBuffer();
      self.postMessage({ id: req.id, progress: 1 });
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
      self.postMessage({ id: req.id, ok: true, result: digest });
      return;
    }

    if (req.op === 'scan-magic') {
      const magic = req.magic;
      if (!Array.isArray(magic) || magic.length === 0 || magic.length > 256 ||
          magic.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
        throw new Error('Firma de búsqueda inválida.');
      }
      const limit = Math.min(req.limit ?? req.blob.size, req.blob.size);
      let carry = new Uint8Array(0);
      let base = 0;
      for await (const chunk of chunks(req.blob, 0, limit)) {
        const merged = new Uint8Array(carry.length + chunk.length);
        merged.set(carry, 0);
        merged.set(chunk, carry.length);

        let found = -1;
        outer: for (let i = 0; i <= merged.length - magic.length; i++) {
          for (let j = 0; j < magic.length; j++) {
            if (merged[i + j] !== magic[j]) continue outer;
          }
          found = base - carry.length + i;
          break;
        }
        if (found !== -1) {
          self.postMessage({ id: req.id, ok: true, result: found });
          return;
        }
        carry = merged.slice(Math.max(0, merged.length - (magic.length - 1)));
        base += chunk.length;
        self.postMessage({ id: req.id, progress: limit ? base / limit : 1 });
      }
      self.postMessage({ id: req.id, ok: true, result: -1 });
      return;
    }

    throw new Error(`Operación de worker desconocida: '${req.op}'.`);
  } catch (err) {
    self.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
