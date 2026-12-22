# Gmail Invoice Scanner Service

Este es un microservicio diseñado para buscar correos de proveedores en Gmail, descargar sus archivos adjuntos (PDF/XML/ZIP), procesar los contenidos y extraer la información estructurada de las facturas (RUC/RUT del emisor, nombre del proveedor, total e ítems). El servicio gestiona internamente el ciclo de vida completo de las cuentas de Gmail conectadas (autorización OAuth, almacenamiento cifrado y renovación de tokens en PostgreSQL), por lo que los llamadores solo necesitan identificar la cuenta a usar por su email.

---

## Características Principales

*   **Búsqueda Inteligente en Gmail**: Filtra correos utilizando la API de Gmail por rango de fechas (`sinceDate`) y lista de correos autorizados (escaneando tanto correos recibidos en `from` como enviados en `to` a esas direcciones).
*   **Descompresión Automática**: Descarga adjuntos comprimidos (`.zip`) y extrae los archivos `.xml` y `.pdf` dentro de ellos.
*   **Parser XML Multi-Formato**: Lector nativo optimizado para los principales formatos de facturación electrónica de Latinoamérica:
    *   **Chile (DTE)**: Identificación de `<RUTEmisor>`, `<RznSoc>`, `<MntTotal>` y líneas de detalle.
    *   **Perú / Colombia (UBL)**: Extracción del proveedor (`cac:Party`), RUC (`PartyIdentification`), Razón Social (`RegistrationName`), Total Neto (`PayableAmount`) e ítems de compra (`cac:InvoiceLine`).
    *   **México (CFDI)**: Configurado para extraer atributos (`ignoreAttrs: false`) de `<cfdi:Emisor>` (Rfc/Nombre), Total e ítems (`cfdi:Concepto`).
    *   **Ecuador (SRI)**: Detección del nodo raíz `<factura>` y extracción de RUC/Razón Social desde `<infoTributaria>`, total desde `<importeTotal>` y productos desde `<detalles>`.
*   **Lector de PDFs local (sin IA)**: si un correo no trae un XML válido, se lee el texto del PDF (pdf.js vía `pdf-parse`) y se extraen los campos con reglas. No hay llamadas externas ni costo por factura.
    *   **Ecuador (RIDE del SRI)**: RUC, número y fecha se toman de la clave de acceso (validada con módulo 11); también razón social, subtotal, IVA, total e ítems.
    *   **Proveedores de EE. UU., Europa y China**: número de factura, fecha, identificación fiscal (EIN, VAT/USt-IdNr, USCC), proveedor, subtotal, impuesto, total y moneda; entiende montos `1,234.56` y `1.234,56`.
    *   Cada resultado lleva `origen: "pdf"` (o `"xml"`) y `needsReview: true` si falta el total o no cuadra con subtotal + impuesto.
    *   Limitación: los PDF escaneados (solo imagen) no tienen texto y van a `fallidas` para revisión manual.
*   **Gestión de Cuentas Gmail vía OAuth**: El propio servicio implementa el flujo completo de autorización de Google (`/auth/google/login` y `/auth/google/callback`), persiste los tokens de cada cuenta conectada en PostgreSQL (cifrados con AES-256-GCM) y los renueva automáticamente cuando expiran, sin intervención del llamador.
*   **Multi-Cuenta**: Soporta múltiples cuentas de Gmail conectadas simultáneamente, identificadas por su email (`accountEmail`) al momento de escanear o descargar adjuntos.

---

## Estructura de Archivos

*   `package.json`: Configuración del proyecto y dependencias (`express`, `cors`, `@google/genai`, `googleapis`, `adm-zip`, `xml2js`, `prisma`).
*   `tsconfig.json`: Configuración del compilador TypeScript.
*   `prisma/schema.prisma`: Modelo `GmailAccount` (cuentas de Gmail conectadas) y sus migraciones.
*   `prisma.config.ts`: Configuración de Prisma (ruta del schema, migraciones y `DATABASE_URL`).
*   `src/index.ts`: Punto de entrada del servidor Express y definición de rutas.
*   `src/scanner.controller.ts`: Controlador de `/scan` y `/download-pdf`, validación de parámetros.
*   `src/scanner.service.ts`: Lógica principal del scanner, integración con Gmail API, extractor ZIP y parseadores XML/PDF.
*   `src/accounts.controller.ts`: Controlador del flujo OAuth y de administración de cuentas conectadas.
*   `src/accounts.service.ts`: Lógica de conexión, persistencia y renovación de tokens de cuentas de Gmail.
*   `src/crypto.util.ts`: Cifrado/descifrado AES-256-GCM de los tokens almacenados.
*   `src/oauth-state.ts`: Firma y verificación del parámetro `state` (protección CSRF del callback OAuth).
*   `src/prisma.ts`: Cliente de Prisma (singleton) usado por `accounts.service.ts`.

---

## Instalación y Configuración

### 1. Clonar e Instalar Dependencias
```bash
pnpm install
```

### 2. Configuración de Variables de Entorno
Crea un archivo `.env` en la raíz del proyecto basándote en el archivo `.env.example`:
```env
PORT=3005
GOOGLE_CLIENT_ID=tu-google-client-id
GOOGLE_CLIENT_SECRET=tu-google-client-secret
GOOGLE_REDIRECT_URI=http://localhost:3005/auth/google/callback
SERVICE_API_KEY=tu-clave-de-servicio

# Postgres donde se persisten las cuentas de Gmail conectadas
DATABASE_URL=postgresql://usuario:password@localhost:5432/gmail_scanner

# Clave de 32 bytes (64 caracteres hex) usada para cifrar los tokens en la base de datos
TOKEN_ENCRYPTION_KEY=$(openssl rand -hex 32)
```
`GOOGLE_REDIRECT_URI` debe coincidir exactamente con el URI de redirección registrado en Google Cloud Console para las credenciales OAuth del proyecto.

### 3. Aplicar las Migraciones de la Base de Datos
Con `DATABASE_URL` apuntando a una instancia de Postgres accesible, aplica el schema de Prisma:
```bash
npx prisma migrate dev
```

### 4. Ejecutar en Modo Desarrollo
Inicia el servidor con recarga automática ante cambios:
```bash
pnpm run dev
```
El servidor estará listo en `http://localhost:3005`.

### 5. Compilar para Producción
```bash
pnpm run build
pnpm start
```
Al iniciar en producción (ver `Dockerfile`), las migraciones pendientes se aplican automáticamente con `prisma migrate deploy` antes de arrancar el servidor.

---

## Utilidad de Pruebas Locales (PDF)

Para probar la lectura de un PDF sin levantar el servidor Express ni conectar Gmail (desde `apps/api`, después de `pnpm run build`):
```bash
node scratch/test_pdf.js <ruta/al/archivo/factura.pdf> [--text]
```
*`--text` imprime también el texto extraído del PDF, útil para ajustar las reglas del parser.*

---

## Pruebas con la API Real (Gmail)

Para realizar pruebas completas de escaneo de bandeja de entrada de Gmail y parseo (XML/PDF) utilizando las APIs reales y credenciales cargadas desde tu archivo `.env`, puedes seguir estos pasos:

1. Conecta una cuenta de Gmail siguiendo el flujo descrito en [Conexión de cuentas de Gmail (OAuth)](#conexión-de-cuentas-de-gmail-oauth) y anota el email conectado.
2. Modifica tu archivo `.env` agregando las siguientes variables:
   ```env
   # Email de la cuenta de Gmail ya conectada mediante /auth/google/login
   TEST_ACCOUNT_EMAIL=compras@empresa.com


   # Configuración de búsqueda de pruebas
   SUPPLIER_EMAILS=proveedor1@mail.com,proveedor2@mail.com
   SINCE_DATE=2026-06-01T00:00:00.000Z (Opcional)
   ```
3. Asegúrate de compilar el proyecto TypeScript:
   ```bash
   pnpm run build
   ```
4. Ejecuta el script de prueba real:
   ```bash
   node scratch/test_real_scanner.js
   ```

---

## Especificación del API

### Seguridad y Autenticación
Todos los endpoints, salvo `GET /health` y `GET /auth/google/callback`, requieren autenticación mediante el encabezado HTTP `x-api-key: <clave_api>`. **Ya no se acepta la clave en la query string** (`?apiKey=`), porque las URLs quedan registradas en logs y proxies.

Existen dos tipos de clave:

| Clave | Origen | Permisos |
|---|---|---|
| **Maestra** | Variable de entorno `SERVICE_API_KEY` | Todo: gestionar API keys, conectar/desconectar cuentas (`/auth/google/login`, `DELETE /accounts/:email`) y acceder a todas las cuentas |
| **Por cliente** | Se crea con `POST /admin/api-keys` (se guarda solo su hash SHA-256) | `/scan`, `/scan-sent`, `/download-pdf` y `GET /accounts`. Puede limitarse a ciertas cuentas con `allowedAccounts` |

Gestión de claves por cliente (requiere la clave maestra):

```bash
# Crear (la clave en claro se muestra una única vez)
curl -X POST https://tu-dominio.com/admin/api-keys \
  -H "x-api-key: $SERVICE_API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "cliente-a", "allowedAccounts": ["compras@empresa.com"]}'

# Listar (sin hashes) y revocar
curl https://tu-dominio.com/admin/api-keys -H "x-api-key: $SERVICE_API_KEY"
curl -X DELETE https://tu-dominio.com/admin/api-keys/<id> -H "x-api-key: $SERVICE_API_KEY"
```

Si `allowedAccounts` está vacío o se omite, la clave puede usar cualquier cuenta conectada. Si tiene cuentas, usar otra `accountEmail` responde `403`.

Medidas adicionales:
* **Helmet**: encabezados de seguridad HTTP.
* **CORS**: cerrado por defecto; se habilitan orígenes con `CORS_ORIGINS`.
* **Rate limiting**: por IP a nivel global (`RATE_LIMIT_GLOBAL`) y por API key en `/scan`, `/scan-sent` y `/download-pdf` (`RATE_LIMIT_SCAN`). Responde `429`. Requiere `TRUST_PROXY` correcto detrás de un proxy.
* **Validación de entrada** (zod): emails y fechas malformados responden `400`. La búsqueda libre de Gmail (`q`) ya no se admite y también responde `400`.
* **Auditoría**: cada petición autenticada se registra en la tabla `AuditLog` (clave, ruta, cuenta, estado, IP y `correlationId`). Nunca se guardan cuerpos, tokens ni claves.
* **Correlation ID**: envía `x-correlation-id: <id>` (letras, números y `._:-`, hasta 128 caracteres) para seguir una petición entre servicios. Si no llega o no es válido, el servicio genera un UUID. El id se devuelve en el encabezado `x-correlation-id` de la respuesta, va al inicio de cada línea de log de esa petición (`[id] …`) y se guarda en `AuditLog`.

`GET /auth/google/callback` es la excepción: lo invoca el navegador del usuario final tras redirigir desde Google, por lo que se protege mediante el parámetro `state` firmado por el propio servicio en vez de la API key.

---

El servicio expone los siguientes endpoints:

### 1. `GET /health`
Verifica el estado de salud y disponibilidad del servicio (no requiere API Key).

* **Respuesta (`200 OK`):**
  ```json
  {
    "status": "ok",
    "service": "gmail-scanner-service"
  }
  ```

---

### `GET /ready`
Comprueba que el servicio puede trabajar: configuración completa y PostgreSQL disponible. Responde `200` o `503` con `{ "status": "...", "checks": { "config": true, "database": true } }`. No requiere API Key. Úsalo para monitorización; `/health` solo indica que el proceso está vivo.

---

### 2. `POST /scan`
Busca en Gmail solo los correos **enviados por las empresas autorizadas** en `supplierEmails`. Antes de descargar nada comprueba que el remitente real esté en esa lista; después descarga los archivos adjuntos (XML/ZIP/PDF) y extrae la información estructurada de las facturas. La cuenta de Gmail a usar debe estar previamente conectada (ver [Conexión de cuentas de Gmail (OAuth)](#conexión-de-cuentas-de-gmail-oauth)); el servicio resuelve y renueva internamente sus tokens.

* **Request Body (JSON):**
  ```json
  {
    "accountEmail": "compras@empresa.com", // Requerido: email de una cuenta de Gmail ya conectada
    "supplierEmails": ["proveedor1@mail.com", "proveedor2@mail.com"], // Requerido: remitentes autorizados. No hay lista global por defecto
    "sinceDate": "2026-06-01T00:00:00.000Z" // Requerido (ISO string o fecha para búsqueda)
  }
  ```
  *Si `accountEmail` no corresponde a una cuenta conectada, responde `404` indicando que debe conectarse primero mediante `/auth/google/login`.*

* **Response Body (`200 OK`):**
  Retorna un objeto JSON con el listado de facturas procesadas y la cantidad de las mismas:
  ```json
  {
    "facturas": [
      {
        "messageId": "18f5043bf7e997a3",
        "attachmentId": "ANGjdJ84...",
        "claveAcceso": "0926202601...", // Clave de acceso / UUID / folio real del documento; se omite si el documento no la trae
        "supplierRuc": "76123456-7",
        "supplierName": "Distribuidora de Repuestos SpA",
        "numeroFactura": "001-002-000123456",
        "fechaEmision": "2026-06-20",
        "subtotal": 100000,
        "iva": 19000,
        "total": 119000,
        "moneda": "USD",
        "items": [
          {
            "nombre": "Filtro de Aceite Heavy Duty",
            "cantidad": 5,
            "precioUnitario": 20000,
            "total": 100000
          }
        ]
      }
    ],
    "count": 1,
    "fallidas": [],
    "truncated": false,
    "cached": 0, // mensajes respondidos desde la caché (sin volver a descargarlos de Gmail)
    "resumen": {
      "mensajes": 1, "xml": 1, "pdf": 0, "needsReview": 0,
      "duplicados": 0, "cached": 0, "fallidas": 0, "fallidasPorTipo": {}
    }
  }
  ```

* **Calidad y eficiencia del escaneo** (igual en `/scan-sent`):
  * **Caché:** cada mensaje ya procesado se guarda en PostgreSQL (`ProcessedMessage`, por cuenta y dirección). En un reescaneo solo se descargan los mensajes nuevos; `cached` dice cuántos vinieron de la caché. Los fallos transitorios de Gmail no se guardan, así que esos mensajes se reintentan en el siguiente escaneo. Al desconectar la cuenta, su caché se borra.
  * **Duplicados:** la misma factura en varios correos (reenvíos, o suelta y dentro de un ZIP) se devuelve una sola vez, por `claveAcceso` o por `supplierRuc` + `numeroFactura`; si hay lectura XML y PDF, gana la del XML. `resumen.duplicados` cuenta las descartadas.
  * **`resumen`:** facturas leídas del XML frente al PDF, cuántas tienen `needsReview` y las `fallidas` agrupadas por tipo (`noEsFactura`, `pdfSinTexto`, `pdfSinCampos`, `pdfDemasiadoGrande`, `pdfIlegible`, `xmlInvalido`, `zipInvalido`, `gmail`, `otro`).
  * **Solo facturas:** las retenciones, guías, notas de débito, pagos y otros documentos que no son facturas ni notas de crédito van a `fallidas` con el error `Document is not an invoice: <tipo>`.
  * **Varias facturas en un correo:** el PDF de un XML ya leído se omite; los demás PDF se leen por si son otras facturas.
  * **Importes en cero:** se devuelven como `0`; un importe que el documento no trae se omite.
  * **`tipoDocumento`:** en resultados XML y en PDF de Ecuador con clave de acceso: `"factura"` o `"notaCredito"` (UBL `CreditNote`, SRI `notaCredito`, DTE 61, CFDI tipo `E`). El total de una nota de crédito viene en positivo: hay que restarlo, no sumarlo.
  * **`claveAcceso`:** ya no se rellena con el `messageId` cuando el documento no trae clave. Para identificar el origen de una factura usa `messageId` + `attachmentId`.
  * **Conexión con Gmail:** los mensajes se procesan en paralelo (`SCAN_CONCURRENCY`, por defecto 8) y las llamadas reintentan con backoff ante `429`/`5xx` y cortes de red. Si Google revocó la autorización (`invalid_grant`), responde **`409`** pidiendo volver a conectar la cuenta.
  * **Escaneos simultáneos:** como máximo `MAX_ACTIVE_SCANS` (4) a la vez y `MAX_ACTIVE_SCANS_PER_ACCOUNT` (2) por cuenta. Por encima responde **`429`** con `Retry-After`. Si el cliente se desconecta, el escaneo se cancela.
  * **Límites de PDF/ZIP:** un PDF de más de `MAX_PDF_BYTES` (15 MB) o que tarde más de `PDF_PARSE_TIMEOUT_MS` (10 s) va a `fallidas`; de un PDF de más de `MAX_PDF_PAGES` (6) páginas solo se leen las 2 primeras y las 2 últimas. Un ZIP con más de `MAX_ZIP_ENTRIES` (50) archivos o más de `MAX_ZIP_UNCOMPRESSED_BYTES` (30 MB) descomprimidos va a `fallidas`.

---

### 3. `POST /scan-sent`
Busca en los correos **enviados** (carpeta Enviados) desde la cuenta de Gmail conectada, para detectar **facturas emitidas** a clientes. Descarga los archivos adjuntos (XML/ZIP/PDF) y extrae la información estructurada, igual que `/scan`, pero filtrando por destinatario (`to:`) en vez de remitente. La cuenta de Gmail a usar debe estar previamente conectada (ver [Conexión de cuentas de Gmail (OAuth)](#conexión-de-cuentas-de-gmail-oauth)).

* **Request Body (JSON):**
  ```json
  {
    "accountEmail": "ventas@empresa.com", // Requerido: email de una cuenta de Gmail ya conectada
    "clientEmails": ["cliente1@mail.com", "cliente2@mail.com"], // Requerido: destinatarios autorizados. No hay lista global por defecto
    "sinceDate": "2026-06-01T00:00:00.000Z" // Requerido (ISO string o fecha para búsqueda)
  }
  ```
  *Si `accountEmail` no corresponde a una cuenta conectada, responde `404` indicando que debe conectarse primero mediante `/auth/google/login`.*

* **Response Body (`200 OK`):**
  Mismo shape que `/scan`, pero cada factura incluye `recipientEmail` (el cliente al que se envió) en vez de un `senderEmail` de proveedor:
  ```json
  {
    "facturas": [
      {
        "messageId": "18f5043bf7e997a3",
        "attachmentId": "ANGjdJ84...",
        "claveAcceso": "0926202601...",
        "supplierName": "Mi Empresa SpA",
        "numeroFactura": "001-002-000123456",
        "fechaEmision": "2026-06-20",
        "total": 119000,
        "moneda": "USD",
        "recipientEmail": "cliente1@mail.com",
        "items": []
      }
    ],
    "count": 1,
    "fallidas": [],
    "truncated": false,
    "cached": 0, // mensajes respondidos desde la caché (sin volver a descargarlos de Gmail)
    "resumen": {
      "mensajes": 1, "xml": 1, "pdf": 0, "needsReview": 0,
      "duplicados": 0, "cached": 0, "fallidas": 0, "fallidasPorTipo": {}
    }
  }
  ```

---

### 4. `GET /download-pdf` y `POST /download-pdf`
Descarga el archivo PDF binario correspondiente a un adjunto de factura en Gmail. Si el adjunto está comprimido dentro de un archivo `.zip`, el endpoint lo descomprimirá automáticamente en memoria y extraerá el PDF. Solo sirve mensajes en los que un escaneo previo de esa cuenta encontró una factura; para cualquier otro responde `404`.

* **Parámetros (enviados como Query Params en `GET` o en el cuerpo JSON en `POST`):**
  * `messageId` (string, requerido): ID del mensaje de Gmail.
  * `attachmentId` (string, requerido): ID del archivo adjunto en Gmail.
  * `accountEmail` (string, requerido): Email de una cuenta de Gmail ya conectada.
  * `filename` (string, opcional): Nombre del PDF, o el `filename` que devolvió el escaneo: si es un XML, se entrega el PDF del mismo nombre o el único que haya. Si hay varios y ninguno coincide, responde `404`. Si se omite, se tomará el primer PDF que se encuentre.

* **Ejemplo de uso con cURL (`GET`):**
  ```bash
  curl -G "http://localhost:3005/download-pdf" \
    --data-urlencode "messageId=18f5043bf7e997a3" \
    --data-urlencode "attachmentId=ANGjdJ84..." \
    --data-urlencode "accountEmail=compras@empresa.com" \
    -H "x-api-key: TU_SERVICE_API_KEY" \
    -o factura.pdf
  ```

* **Ejemplo de uso con cURL (`POST`):**
  ```bash
  curl -X POST "http://localhost:3005/download-pdf" \
    -H "Content-Type: application/json" \
    -H "x-api-key: TU_SERVICE_API_KEY" \
    -d '{
      "messageId": "18f5043bf7e997a3",
      "attachmentId": "ANGjdJ84...",
      "accountEmail": "compras@empresa.com"
    }' \
    -o factura.pdf
  ```

* **Respuesta (`200 OK`):**
  Retorna el archivo binario del PDF listo para su descarga, configurando automáticamente las cabeceras correspondientes:
  * `Content-Type: application/pdf`
  * `Content-Disposition: attachment; filename="nombre_de_archivo.pdf"`

---

## Conexión de cuentas de Gmail (OAuth)

Antes de poder usar `/scan`, `/scan-sent` o `/download-pdf` con un `accountEmail`, esa cuenta de Gmail debe conectarse una vez mediante el flujo OAuth expuesto por el propio servicio.

### Flujo completo

1. **Manager/CarMora inicia la conexión**: llama a `GET /auth/google/login` con `x-api-key`, y recibe la URL de consentimiento de Google.
2. **El usuario final autoriza el acceso**: Manager abre esa URL en el navegador del usuario dueño de la cuenta de Gmail a conectar; el usuario acepta los permisos solicitados (solo lectura del correo, `gmail.readonly`).
3. **Google redirige al callback**: `GET /auth/google/callback` recibe el `code` y el `state`, intercambia el código por tokens, obtiene el email de la cuenta y persiste sus tokens cifrados en la base de datos.
4. **La cuenta queda disponible**: a partir de ese momento, `POST /scan`, `/scan-sent` y `/download-pdf` pueden usar esa cuenta indicando su email en `accountEmail`.

### 5. `GET /auth/google/login`
Genera la URL de autorización de Google. Requiere `x-api-key`.

* **Respuesta (`200 OK`):**
  ```json
  { "authUrl": "https://accounts.google.com/o/oauth2/v2/auth?..." }
  ```

### 6. `GET /auth/google/callback`
Endpoint al que Google redirige tras el consentimiento del usuario. No requiere `x-api-key`; se protege mediante el parámetro `state`. Responde una página HTML simple indicando el resultado (éxito, cancelación, enlace expirado o error).

### 7. `GET /accounts`
Lista las cuentas de Gmail conectadas (nunca expone tokens). Requiere `x-api-key`.

* **Respuesta (`200 OK`):**
  ```json
  {
    "accounts": [
      { "email": "compras@empresa.com", "connectedAt": "2026-07-01T10:00:00.000Z", "updatedAt": "2026-08-10T09:00:00.000Z" }
    ],
    "count": 1
  }
  ```

### 8. `DELETE /accounts/:email`
Desconecta una cuenta de Gmail: retira el permiso en Google, elimina sus tokens y la caché de facturas extraídas (`ProcessedMessage`), y quita la cuenta de las API keys (una clave que se queda sin cuentas se revoca). Requiere la clave maestra.

* **Respuesta (`200 OK`):**
  ```json
  { "userMessage": "Cuenta desconectada correctamente.", "email": "compras@empresa.com", "googleRevoked": true }
  ```
  Si Google no confirma la retirada, los datos se borran igual y `googleRevoked` es `false`. Responde `404` si la cuenta indicada no está conectada.

### Páginas públicas (`/`, `/privacidad`, `/terminos`)
Las sirve el propio servicio desde `apps/api/public/`, sin `x-api-key`. Son las páginas de inicio, política de privacidad y términos que Google exige en la pantalla de consentimiento. Si cambia lo que el servicio lee o guarda de Gmail, hay que actualizar `privacidad.html` en el mismo cambio, porque Google la contrasta con el uso real del permiso.

---

## Configurar Google Cloud para FactMail

`gmail.readonly` es un **scope restringido**. Para que lo usen cuentas externas en producción, Google exige verificar la app y una evaluación de seguridad anual (CASA) hecha por un laboratorio autorizado. Ese proceso es de pago y tarda semanas. Mientras tanto, la app funciona en modo **Testing**: hasta 100 usuarios de prueba, y los refresh tokens caducan a los 7 días, así que cada cuenta hay que volver a conectarla por semana (el servicio responde `409` cuando eso pasa).

1. **Dominio:** apunta el DNS de tu dominio (`DOMAIN`) al servidor, despliega con Caddy o Dokploy y comprueba que `https://<DOMAIN>/`, `/privacidad` y `/terminos` cargan.
2. **Verificar el dominio** en [Google Search Console](https://search.google.com/search-console) con la misma cuenta de Google que administra el proyecto (registro DNS TXT).
3. **Proyecto y API:** en [Google Cloud Console](https://console.cloud.google.com/) crea un proyecto y habilita la **Gmail API**.
4. **Google Auth Platform → Branding:**
   * Nombre de la app: `FactMail`. Correo de asistencia y contacto del desarrollador: el de contacto.
   * Página principal: `https://<DOMAIN>/`. Política de privacidad: `https://<DOMAIN>/privacidad`. Términos: `https://<DOMAIN>/terminos`.
   * Dominios autorizados: tu dominio raíz (por ejemplo `tu-dominio.com`).
5. **Audience:** tipo de usuario **External**, estado **Testing**. Añade como *test users* las cuentas de Gmail que vas a conectar.
6. **Data access:** añade solo `https://www.googleapis.com/auth/gmail.readonly`.
7. **Clients:** crea un cliente OAuth de tipo **Web application** con el URI de redirección `https://<DOMAIN>/auth/google/callback`. Copia el ID y el secreto a `GOOGLE_CLIENT_ID` y `GOOGLE_CLIENT_SECRET`, y pon el mismo URI en `GOOGLE_REDIRECT_URI`.
   * Para pruebas locales añade también `http://localhost:3005/auth/google/callback`. Google acepta `http` solo para `localhost`.
8. **Publicar (cuando toque):** en *Audience* pulsa *Publish app* y envía la verificación. Google pide justificar el uso del scope y un vídeo que muestre el flujo de consentimiento y el uso de los datos, y después la evaluación CASA.

### Prueba del flujo completo

Con el servicio desplegado (o en local con `pnpm run dev`) y `SERVICE_API_KEY` en el entorno:

```bash
BASE=https://<DOMAIN>   # o http://localhost:3005
# 1. URL de consentimiento: ábrela en el navegador con una cuenta de prueba y acepta
curl -s -H "x-api-key: $SERVICE_API_KEY" $BASE/auth/google/login
# 2. La cuenta aparece conectada
curl -s -H "x-api-key: $SERVICE_API_KEY" $BASE/accounts
# 3. Escaneo; repetirlo debe devolver "cached" igual al número de mensajes
curl -s -X POST $BASE/scan -H "x-api-key: $SERVICE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"accountEmail":"<cuenta>","supplierEmails":["<proveedor>"],"sinceDate":"2026-01-01"}'
# 4. Descarga del PDF de una factura (messageId y attachmentId salen del paso 3)
curl -s -o factura.pdf "$BASE/download-pdf?accountEmail=<cuenta>&messageId=<id>&attachmentId=<att>" -H "x-api-key: $SERVICE_API_KEY"
# 5. Desconexión: borra tokens y caché
curl -s -X DELETE -H "x-api-key: $SERVICE_API_KEY" $BASE/accounts/<cuenta>
```

---

## Despliegue con Caddy (HTTPS)

Alternativa a Dokploy: `docker-compose.yml` levanta el servicio junto con [Caddy](https://caddyserver.com), que actúa como reverse proxy y obtiene certificados TLS automáticamente. La app no publica puertos: solo es accesible a través de Caddy.

1. Copia `.env.example` a `.env` y completa las variables (incluyendo `DOMAIN`, p. ej. `facturas.tu-dominio.com`, y `DATABASE_URL` de una base de datos accesible desde el servidor).
2. Apunta el DNS del dominio al servidor y abre los puertos `80` y `443` (TCP) y `443` (UDP, HTTP/3).
3. Ajusta `GOOGLE_REDIRECT_URI` a `https://<DOMAIN>/auth/google/callback` y regístrala en Google Cloud Console.
4. Inicia:
   ```bash
   docker compose up -d --build
   ```
5. Comprueba `https://<DOMAIN>/health`.

`TRUST_PROXY=1` ya está fijado en el compose (un único proxy delante). Si añades otro proxy o CDN delante de Caddy, súbelo en consecuencia; si no, el rate limiting vería la IP del proxy en lugar de la del cliente. Los certificados se guardan en el volumen `caddy_data`: no lo borres o se volverán a solicitar.

## Despliegue en Dokploy

Este servicio está totalmente preparado para ser desplegado en **Dokploy** (una plataforma autohospedada basada en Docker) mediante el uso del `Dockerfile` multi-stage incluido.

### Pasos para el Despliegue:

1. **Crear la aplicación en Dokploy**:
   - En tu panel de Dokploy, ve a **Projects**, selecciona tu proyecto (o crea uno nuevo) y crea una nueva **Application**.
   - Conecta tu cuenta de GitHub/GitLab y selecciona el repositorio `ServFacGmail` y la rama de despliegue (por ejemplo, `main`).

2. **Configurar el tipo de Build**:
   - En la sección **Build Configuration** de la aplicación, selecciona **Dockerfile** como el método de compilación.
   - Asegúrate de dejar la ruta del Dockerfile como `./Dockerfile` (la raíz del proyecto).

3. **Configurar Variables de Entorno**:
   - Ve a la pestaña **Environment** en la configuración de la aplicación de Dokploy.
   - Registra las siguientes variables de entorno requeridas:
     * `PORT`: `3005` (o el puerto en el que prefieras que escuche el contenedor).
     * `SERVICE_API_KEY`: Clave maestra (admin). Úsala para crear las API keys por cliente (`POST /admin/api-keys`).
     * `CORS_ORIGINS`, `TRUST_PROXY`, `RATE_LIMIT_GLOBAL`, `RATE_LIMIT_SCAN`: (Opcionales) ver "Seguridad y Autenticación". En Dokploy `TRUST_PROXY=1` (valor por defecto).
     * `SCAN_CONCURRENCY`, `MAX_PDF_BYTES`, `MAX_PDF_PAGES`, `PDF_PARSE_TIMEOUT_MS`, `MAX_ZIP_ENTRIES`, `MAX_ZIP_UNCOMPRESSED_BYTES`: (Opcionales) concurrencia y límites del escaneo, ver `POST /scan`.
     * `MAX_ACTIVE_SCANS`, `MAX_ACTIVE_SCANS_PER_ACCOUNT`: (Opcionales) escaneos simultáneos por proceso y por cuenta.
     * `SHUTDOWN_TIMEOUT_MS`: (Opcional, por defecto `25000`) espera a las peticiones en curso al parar. El periodo de gracia del contenedor debe ser mayor (Docker usa 10 s por defecto).
     * `AUDIT_RETENTION_DAYS`: (Opcional, por defecto `90`) días que se conserva el `AuditLog`; las filas más antiguas se borran al arrancar y cada 24 h.
     * `GOOGLE_CLIENT_ID`: Tu ID de cliente OAuth de Google.
     * `GOOGLE_CLIENT_SECRET`: Tu secreto de cliente OAuth de Google.
     * `GOOGLE_REDIRECT_URI`: URL pública y exacta de `/auth/google/callback` (ej. `https://tu-dominio.com/auth/google/callback`), registrada también en Google Cloud Console.
     * `DATABASE_URL`: Cadena de conexión a la instancia de PostgreSQL donde se persisten las cuentas conectadas.
     * `TOKEN_ENCRYPTION_KEY`: Clave de 32 bytes en hex (`openssl rand -hex 32`) para cifrar los tokens en la base de datos.

   Al arrancar, el contenedor aplica automáticamente las migraciones pendientes de Prisma (`prisma migrate deploy`) antes de iniciar el servidor.

4. **Configurar Puertos y Redirección**:
   - En la sección de **Ports**, asegúrate de exponer el puerto configurado (ej. `3005`). Dokploy redirigirá automáticamente el tráfico HTTPS de tu dominio asignado al puerto `3005` del contenedor.

5. **Desplegar**:
   - Haz clic en **Deploy**. Dokploy clonará el repositorio, ejecutará el build multi-stage definido en el `Dockerfile` (compilando el TypeScript y descartando las dependencias de desarrollo para mantener la imagen ligera), y arrancará el servicio.
