# Plan Consolidado de Mejoras: Gmail Invoice Scanner Service

Este documento detalla el plan de mejoras estructurado en 3 fases de acuerdo a su prioridad, urgencia e impacto en producción. También registra el estado actual de implementación de cada punto.

---

## Fase 1 — Crítico (Estabilidad y Seguridad)
*Objetivo: Garantizar la integridad de los datos y evitar fugas de información o consumo ilimitado de recursos antes de exponer el servicio a volumen real.*

| ID | Mejora | Descripción / Por qué es urgente | Estado |
| :--- | :--- | :--- | :---: |
| **1** | **Paginación en `messages.list`** | Evita la pérdida silenciosa de facturas cuando hay más de 100 correos (límite por defecto de la API) coincidentes con la consulta en el rango de búsqueda. | **Listo (Completado)** |
| **2** | **Tope de Seguridad + Flag `truncated`** | Protege el servicio de timeouts ante búsquedas demasiado amplias introduciendo un límite de `MAX_MESSAGES_PER_SCAN = 500` y retornando `truncated: true` para indicar que existen más resultados. | **Listo (Completado)** |
| **3** | **Surfacing de Errores (`fallidas`)** | Evita tragar errores de descarga o parseo silenciosamente. Devuelve una lista de objetos `fallidas` detallando `messageId`, `filename` y `error` para que el caller conozca la integridad del lote. | **Listo (Completado)** |
| **4** | **`requireApiKey` Fallo Cerrado (Fail-Closed)** | Si la variable de entorno `SERVICE_API_KEY` no está configurada, el servicio responde inmediatamente con un error HTTP `503 Service Unavailable` en lugar de omitir la validación. | **Listo (Completado)** |

---

## Fase 2 — Importante (Robustez y Escalabilidad)
*Objetivo: Optimizar la operación del servicio bajo cargas reales, facilitar el diagnóstico de errores y flexibilizar la configuración.*

| ID | Mejora | Detalle Técnico | Estado |
| :--- | :--- | :--- | :---: |
| **5** | **Validación Cruzada de Totales (PDF)** | Validar que `subtotal + iva` coincida (±1 %) con el `total` leído del PDF; si no coincide o falta el total, el resultado lleva `needsReview: true`. Implementado en el lector local `pdf-invoice.parser.ts` (Gemini se retiró). | **Listo (Completado)** |
| **6** | **Retry con Backoff Exponencial** | Implementar lógica de reintento ante fallos temporales (como errores `429 Too Many Requests` o `500 Internal Server Error` de Gmail) para recuperar llamadas fallidas automáticamente. Hecho en `gmail.util.ts` (`withRetry`: 4 intentos, backoff con jitter, respeta `Retry-After`; `invalid_grant` → `409`). | **Listo (Completado)** |
| **7** | **Correlation ID por Scan** | Propagar un identificador único de petición (`correlationId`) desde CarMora / Manager hacia este servicio para unificar y rastrear los logs a través de todo el flujo distribuido. Hecho en `correlation.ts`: cabecera `x-correlation-id` (o un UUID generado), devuelta en la respuesta, como prefijo de cada log de la petición (`AsyncLocalStorage`) y guardada en `AuditLog`. | **Listo (Completado)** |
| **8** | **Test de Paginación Multi-Página** | Agregar pruebas unitarias robustas que verifiquen el funcionamiento del bucle de paginación recursiva para evitar regresiones silenciosas en futuras actualizaciones de código. | **Listo (Completado)** |
| **9** | **Modelo de Gemini Configurable** | Obsoleto: los PDF ahora se leen localmente sin IA (`pdf-invoice.parser.ts`). | *Descartado* |

---

## Fase 3 — Eficiencia y Monitoreo (Optimización)
*Objetivo: Incrementar la eficiencia operativa de red/cuota y preparar el servicio para grandes escalas de tráfico.*

| ID | Mejora | Detalle Técnico | Estado |
| :--- | :--- | :--- | :---: |
| **10** | **Filtro de Extensión en Query de Gmail** | Modificar la búsqueda en Gmail para usar `has:attachment {filename:pdf filename:xml filename:zip}`. Esto evita traer y evaluar mensajes con adjuntos no soportados (firmas, logos). | **Listo (Completado)** |
| **11** | **Métrica XML vs PDF** | Registrar el porcentaje de facturas resueltas por XML (exacto) vs. por lectura de texto del PDF (campo `origen`), y cuántas quedan con `needsReview`, para medir la calidad del lector local. Hecho: campo `resumen` en la respuesta y en el log de cada escaneo. | **Listo (Completado)** |
| **12** | **Concurrencia Controlada (Tope por Buzón)** | Los mensajes se procesan en paralelo con `mapWithConcurrency` (`SCAN_CONCURRENCY`, por defecto 8, muy por debajo de la cuota de 250 unidades/s por usuario) y `withRetry` absorbe los 429. | **Listo (Completado)** |

| **13** | **Caché de mensajes procesados** | Tabla `ProcessedMessage` (por cuenta, dirección y mensaje, con `PARSER_VERSION`): un reescaneo solo descarga los mensajes nuevos. Los fallos transitorios no se guardan; se borra en cascada con la cuenta. | **Listo (Completado)** |
| **14** | **Límites de PDF y ZIP** | pdf.js corre en un `worker_thread`, que se termina al pasar el tope de tiempo (10 s); también hay tope de tamaño (15 MB) y de páginas (solo las 2 primeras y las 2 últimas a partir de 7). ZIP: máximo 50 archivos y 30 MB descomprimidos. | **Listo (Completado)** |
| **15** | **Calidad de datos** | Ya no se inventa `claveAcceso` con el `messageId`; las facturas repetidas se deduplican (XML gana a PDF); `fechaEmision` del XML se normaliza a `YYYY-MM-DD`. | **Listo (Completado)** |
| **16** | **Retención del AuditLog** | `audit-retention.ts` borra las filas de más de `AUDIT_RETENTION_DAYS` (90) al arrancar y cada 24 h. | **Listo (Completado)** |

---

## Resumen de Progreso

Actualmente, el servicio ha resuelto por completo la **Fase 1** (Crítica), asegurando una base firme para producción. Adicionalmente, se han adelantado elementos estratégicos de las Fases 2 y 3 (tests de regresión de paginación y optimización de query nativa de Gmail).

> [!NOTE]
> Todos los cambios completados cuentan con sus correspondientes pruebas unitarias y de integración pasando con éxito en Jest (`npm test`).
