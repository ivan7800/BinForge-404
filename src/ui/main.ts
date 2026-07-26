/**
 * src/ui/main.ts — entrada de la aplicación en navegador.
 *
 * El worker se embebe como texto (import `?raw`) y se instancia vía
 * Blob URL en runtime — NO como archivo externo. Es deliberado: la app
 * debe abrirse con doble clic (file://), donde un Worker de tipo módulo
 * cargado por URL relativa no funciona en todos los navegadores/contextos.
 * Con Blob, el worker corre sin ninguna petición de red o de disco.
 */
import workerSource from '../workers/binary.worker.js?raw';
import { initApp, buildSampleFile } from './app';
import { actions, attachWorker } from '../state/Store';
import { WorkerBridge } from '../services/WorkerBridge';
import './style.css';

try {
  const blob = new Blob([workerSource], { type: 'application/javascript' });
  const workerUrl = URL.createObjectURL(blob);
  const worker = new Worker(workerUrl);
  URL.revokeObjectURL(workerUrl);
  const workerBridge = new WorkerBridge(worker);
  attachWorker(workerBridge);
  window.addEventListener('pagehide', () => workerBridge.dispose(), { once: true });
} catch (err) {
  // Sin soporte de Worker en este contexto: la app sigue funcionando
  // (el CRC32 del archivo completo queda deshabilitado, nada más).
  console.warn('[BinForge] Worker no disponible:', err);
}

initApp(document);
void actions.loadFile(buildSampleFile());
