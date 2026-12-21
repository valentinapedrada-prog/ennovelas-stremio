# Ennovelas PRO para Stremio

Addon comunitario que intenta leer el catálogo y las fichas públicas de Ennovelas PRO.

## Instalación en Render

1. Sube todos los archivos de esta carpeta a la raíz del repositorio GitHub `ennovelas-stremio`.
2. En Render: **New + → Blueprint**.
3. Selecciona el repositorio `ennovelas-stremio`, rama `main`, archivo `render.yaml`.
4. Pulsa **Deploy Blueprint**.
5. Cuando el servicio esté `Live`, abre `https://TU-SERVICIO.onrender.com/manifest.json`.
6. Instala esa URL en Stremio.

## Limitación importante de reproducción

La primera versión lee el enlace VidSpeeds del parámetro `post` de Manaw, pero no extrae un MP4 directo. VidSpeeds entrega una página HTML de descarga/reproductor y el enlace directo puede depender de cookies, tokens o mecanismos temporales. Por seguridad y para no mostrar una página HTML como si fuera vídeo, el addon ofrece VidSpeeds como enlace externo.

Por tanto, esta versión sirve para probar catálogo/fichas/episodios y el enlace externo. **No garantiza reproducción nativa dentro del reproductor Stremio.** Esa parte requiere verificar y mantener un extractor compatible con las condiciones y mecanismos públicos del proveedor.

## Diagnóstico

- `https://TU-SERVICIO.onrender.com/health` debe responder `ok`.
- `https://TU-SERVICIO.onrender.com/manifest.json` debe mostrar el manifiesto.
- Si el catálogo aparece vacío, consulta los Logs de Render: el HTML o los selectores de Ennovelas pueden haber cambiado.
