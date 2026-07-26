# Política de seguridad

## Versiones soportadas

Solo la última versión publicada recibe correcciones de seguridad.

## Reporte responsable

No publiques datos sensibles ni archivos binarios privados en una incidencia pública. Reporta el problema mediante un aviso privado de seguridad del repositorio o contacta al mantenedor a través de su perfil de GitHub.

Incluye:

- versión o commit afectado;
- navegador y sistema operativo;
- pasos mínimos para reproducir;
- impacto esperado;
- prueba de concepto sin datos de terceros.

## Modelo de privacidad

BinForge 404 no necesita backend: los archivos se procesan localmente. No obstante, el usuario sigue siendo responsable de trabajar en un dispositivo confiable, usar una copia del archivo original y revisar el binario exportado antes de sustituir datos importantes.

## Alcance conocido

- La CSP permite script y estilo inline porque el build final es un único HTML autocontenido.
- Los schemas importados son datos no confiables y se validan, pero no deben considerarse una firma de autenticidad del formato.
- Un archivo válido pero especialmente diseñado puede consumir memoria hasta los límites configurados.
