# BinForge 404

Editor local de archivos binarios guiado por schemas JSON. Permite abrir, detectar, inspeccionar, editar, comparar, validar checksums y exportar una copia reparada sin enviar el archivo a ningún servidor.

**Versión auditada:** 3.1.1
**Licencia:** MIT
**Destino:** navegador moderno, archivo offline y GitHub Pages.

## Funciones principales

- Motor binario tipado con límites estrictos para enteros, floats, strings, bytes y arrays.
- Detección automática por firma y selección manual de formato.
- Importación de schemas JSON con validación runtime de entrada no confiable.
- CRC32 y SHA-256; reparación obligatoria antes de exportar.
- Historial de deshacer/rehacer acotado por pasos y memoria.
- Comparación de campos y primeros 256 bytes entre dos archivos compatibles.
- Worker embebido para CRC32 por chunks y progreso sin bloquear la interfaz.
- Diseño responsive, navegación por teclado, mensajes accesibles y objetivos táctiles de 44 px.
- Build de producción en un único `dist/index.html`, sin dependencias de red en ejecución.

## Límites deliberados

- Tamaño máximo editable: **32 MiB**. El motor conserva el archivo y snapshots completos para garantizar deshacer y exportación íntegra.
- El mapa hexadecimal muestra los primeros 256 bytes; no es un editor hexadecimal completo.
- Solo se admite UTF-8 para escritura de strings.
- La versión actual incluye dos schemas de demostración. Los formatos reales deben añadirse o importarse.
- No incluye manifest ni service worker: funciona offline como HTML autocontenido, pero no es una PWA instalable.

## Estructura

```text
.github/
  workflows/ci.yml
  workflows/deploy.yml
  dependabot.yml
src/
  core/engine/BinaryEngine.ts
  core/schema/types.ts
  plugins/FormatPlugin.ts
  plugins/schemas/*.json
  services/Validator.ts
  services/WorkerBridge.ts
  state/Store.ts
  ui/app.ts
  ui/main.ts
  ui/style.css
  workers/binary.worker.js
tests/
  engine.test.ts
  validator.test.ts
  store.test.ts
  ui.smoke.test.ts
  e2e-file-protocol.test.ts
index.html
vite.config.ts
```

## Desarrollo local

Requisitos: Node.js 20.19–24 y npm 10 o superior.

```bash
npm ci
npm run dev
```

Comprobación completa:

```bash
npm run check
```

E2E real contra el artefacto autocontenido:

```bash
npx playwright install chromium
npm run test:e2e
```

Build:

```bash
npm run build
```

El resultado se genera en `dist/index.html`. Ese archivo puede abrirse directamente o servirse desde cualquier hosting estático.

## Añadir un formato

Un formato mínimo necesita identificador, endianness, firma opcional y campos:

```json
{
  "id": "mi-formato-v1",
  "name": "Mi formato",
  "endianness": "little",
  "minSize": 16,
  "magic": { "offset": 0, "bytes": [77, 73, 70, 49] },
  "fields": [
    { "key": "magic", "offset": 0, "type": "uint32", "readonly": true },
    { "key": "score", "offset": 4, "type": "uint32" },
    { "key": "crc", "offset": 12, "type": "uint32", "computed": "crc32", "range": [0, 12] }
  ]
}
```

Los schemas importados se validan antes de registrarse: claves duplicadas, offsets fraccionarios, tipos inexistentes, rangos inválidos, arrays desmesurados y checksums incompatibles se rechazan.

## Publicar en GitHub Pages

1. Crea un repositorio llamado `binforge-404`.
2. Sube el contenido de esta carpeta a la raíz del repositorio.
3. Usa `main` como rama principal.
4. En **Settings → Pages**, selecciona **GitHub Actions** como origen.
5. Haz push. `.github/workflows/deploy.yml` ejecutará typecheck, tests, build y despliegue.
6. Revisa **Actions** hasta que `Deploy to GitHub Pages` aparezca en verde.

La configuración `base: './'` evita rutas absolutas y mantiene compatibilidad con repositorios de proyecto de GitHub Pages.

## Seguridad y privacidad

- Todo el procesamiento ocurre en el navegador.
- No hay telemetría, backend, CDN ni subida de archivos.
- La CSP bloquea objetos, formularios y conexiones no previstas.
- Los enlaces y recursos de producción quedan embebidos en un único archivo.
- Consulta [SECURITY.md](SECURITY.md) para reportar vulnerabilidades.

## Documentación de auditoría

- [AUDIT_REPORT.md](AUDIT_REPORT.md)
- [CHANGELOG.md](CHANGELOG.md)
- [MODIFIED_FILES.md](MODIFIED_FILES.md)
