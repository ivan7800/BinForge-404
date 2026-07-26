import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Salida: UN SOLO index.html con JS, CSS y worker inlineados en base64/blob.
// Requisito duro del proyecto: debe abrirse con doble clic vía file://
// (patrón de todo el portfolio de apps offline), sin servidor ni build step
// para el usuario final. base:'./' además mantiene compatibilidad con
// GitHub Pages bajo cualquier nombre de repo, por si se sirve por HTTP.
export default defineConfig({
  base: './',
  plugins: [viteSingleFile({ useRecommendedBuildConfig: true, inlinePattern: ['**/*'] })],
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    cssCodeSplit: false,
    sourcemap: false,
  },
  test: {
    environment: 'node',
  },
});
