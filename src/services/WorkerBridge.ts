/**
 * services/WorkerBridge.ts
 * Proxy RPC sobre el worker: cada operación devuelve una Promise y emite
 * progreso opcional. El hilo principal nunca bloquea.
 */

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  onProgress?: (p: number) => void;
};

export class WorkerBridge {
  private worker: Worker;
  private pending = new Map<number, Pending>();
  private nextId = 1;

  /**
   * Recibe la instancia ya creada. El bootstrap puede usar una Blob URL embebida,
   * lo que mantiene el worker disponible tanto en GitHub Pages como en file://.
   */
  constructor(worker: Worker) {
    this.worker = worker;
    this.worker.onmessage = (ev) => this.route(ev.data);
    this.worker.onerror = (ev) => {
      const err = new Error(`[WorkerBridge] ${ev.message}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
  }

  private route(msg: { id: number; ok?: boolean; result?: unknown; error?: string; progress?: number }): void {
    const p = this.pending.get(msg.id);
    if (!p) return;

    if (msg.progress !== undefined && msg.ok === undefined) {
      p.onProgress?.(msg.progress);
      return;
    }
    this.pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error ?? 'Error desconocido en worker.'));
  }

  private call<R>(payload: object, onProgress?: (p: number) => void): Promise<R> {
    const id = this.nextId++;
    return new Promise<R>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, onProgress });
      try {
        this.worker.postMessage({ id, ...payload });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  crc32(blob: Blob, range?: [number, number], onProgress?: (p: number) => void): Promise<number> {
    return this.call<number>(
      { op: 'crc32', blob, start: range?.[0], end: range?.[1] },
      onProgress
    );
  }

  sha256(blob: Blob, range?: [number, number], onProgress?: (p: number) => void): Promise<Uint8Array> {
    return this.call<Uint8Array>(
      { op: 'sha256', blob, start: range?.[0], end: range?.[1] },
      onProgress
    );
  }

  scanMagic(blob: Blob, magic: number[], limit?: number, onProgress?: (p: number) => void): Promise<number> {
    return this.call<number>({ op: 'scan-magic', blob, magic, limit }, onProgress);
  }

  dispose(): void {
    this.worker.terminate();
    const err = new Error('[WorkerBridge] Worker finalizado antes de completar la operación.');
    for (const pending of this.pending.values()) pending.reject(err);
    this.pending.clear();
  }
}
