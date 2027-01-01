# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Gmail Invoice Scanner Service — a Node/TypeScript/Express microservice. It searches a Gmail inbox for invoice emails from/to a set of supplier addresses, downloads PDF/XML/ZIP attachments, and parses them into structured invoice data (RUC/RUT, supplier name, totals, line items). The service owns the OAuth lifecycle for the Gmail accounts it scans: it implements the full Google consent flow, persists each connected account's tokens (encrypted) in PostgreSQL via Prisma, and refreshes them automatically. Callers identify which account to use by email (`accountEmail`) — they never handle raw Gmail tokens.

## Commands

```bash
pnpm run dev     # nodemon + ts-node, runs src/index.ts directly (no build step)
pnpm run build   # tsc -> dist/
pnpm start        # node dist/index.js (requires build first)
pnpm test         # jest (all tests)
```

Run a single test file or test case:
```bash
pnpm test src/tests/scanner.service.test.ts
pnpm test -t "should parse Chile (DTE) XML structure correctly"
```

Local manual testing utilities (bypass the HTTP layer, read credentials from `.env`):
```bash
node scratch/test_pdf.js <path/to/invoice.pdf> [--text]   # test local PDF extraction in isolation (needs `pnpm run build`)
node scratch/test_real_scanner.js                    # test the full scan() flow against a connected Gmail account (needs TEST_ACCOUNT_EMAIL)
```

Prisma / database:
```bash
pnpm exec prisma migrate dev --name <name>   # create + apply a migration in development (needs DATABASE_URL)
pnpm exec prisma generate                     # regenerate the Prisma Client after schema changes (also runs on pnpm install via postinstall)
```

## Architecture

- `src/index.ts` — Express app setup and route wiring: `helmet`, CORS (closed unless `CORS_ORIGINS`), `trust proxy` (`TRUST_PROXY`), the global rate limiter, body parsing (50mb, for base64 payloads), then per-route middleware chains (`requireApiKey` → `scanLimiter` → `auditAccess` → `enforceAccountScope` → `validate`; auditing goes before the permission checks so 403s are recorded). `GET /auth/google/callback` is the one route deliberately left off `requireApiKey` (see below). `apps/api/public/` (home, `/privacidad`, `/terminos`, required by Google's OAuth consent screen for the app "FactMail") is served by `express.static` right after `globalLimiter` (so it is rate limited per IP), also without auth; the Dockerfile copies it into the runner image. Keep `privacidad.html` in sync with what the service reads and stores from Gmail.
- `src/auth.middleware.ts` — `requireApiKey` (header `x-api-key` only; `?apiKey=` is no longer accepted) resolves a principal onto `req.auth`. `SERVICE_API_KEY` is the **master/admin key** (compared with `safeEqual`, fails closed with 503 if unset); any other key is looked up by SHA-256 hash via `ApiKeysService.verifyKey`. `requireAdmin` guards `/auth/google/login`, `DELETE /accounts/:email` and `/admin/api-keys*`; `enforceAccountScope` returns 403 when a key's `allowedAccounts` (empty = all) doesn't include the requested `accountEmail`.
- `src/api-keys.service.ts` / `src/api-keys.controller.ts` — per-client API keys (`ApiKey` table: only the hash + a display prefix are stored; the plaintext `sfg_…` key is returned once on creation). Admin routes `POST/GET /admin/api-keys`, `DELETE /admin/api-keys/:id` (revoke = sets `revokedAt`).
- `src/rate-limit.ts` — `globalLimiter` (per IP, before auth, `RATE_LIMIT_GLOBAL`) and `scanLimiter` (per key id, `RATE_LIMIT_SCAN`); limits are read from env when the module loads. 429 uses the `{ userMessage, technicalError }` shape.
- `src/validation.ts` — zod schemas + `validate()` middleware. It only rejects values that are present but malformed; missing/non-array fields are deliberately left to the controllers so their existing Spanish messages and `technicalError` strings keep working.
- `src/correlation.ts` — `correlationId` middleware (registered right after body parsing, because body-parser's stream callbacks lose the async context): takes `x-correlation-id` if it matches `[A-Za-z0-9._:-]{1,128}`, otherwise generates a UUID, echoes it in the response header and keeps it in an `AsyncLocalStorage` (`getCorrelationId()`). `prefixConsoleWithCorrelationId()` (called from `index.ts`) wraps `console.log/info/warn/error` to prefix `[id]` while a request is handled, so no logging call site needs the id passed in.
- `src/audit.middleware.ts` — `auditAccess` writes an `AuditLog` row when the response closes, with status 499 if the client left first (key id, `METHOD route`, account, status, IP, `correlationId`). Never stores bodies, tokens or keys; write failures are logged and swallowed.
- `src/scanner.controller.ts` — `ScannerController` validates request input (`accountEmail`, `sinceDate` and the authorized `supplierEmails`/`clientEmails`; there is no env default and `q` is rejected with 400), resolves an authenticated Gmail client via `AccountsService.getAuthorizedClient(accountEmail)`, and translates `ScannerService` results into HTTP responses. All error responses use a `{ userMessage, technicalError }` shape — `userMessage` is Spanish, user-facing; `technicalError` is the raw error for logs/debugging. `AccountNotFoundError` maps to `404`.
- `src/scanner.service.ts` — all the invoice-scanning logic, organized around public entry points taking an already-authenticated `authClient: Auth.OAuth2Client` (imported from `googleapis`, not the standalone `google-auth-library` package — see "OAuth client typing" below):
  - `scan(req)` / `scanSent(req)` — only build the Gmail query (`from:` each of `supplierEmails`, or `in:sent` + `to:` each of `clientEmails`) and call the shared private `runScan`: `listMessages` (paginated, `withRetry`, capped at `MAX_MESSAGES_PER_SCAN = 500` → `truncated`), split cached/new ids, `processMessage` for the new ones through `mapWithConcurrency(SCAN_CONCURRENCY)`, save cacheable results, `dedupeInvoices`, and build `resumen`. `scan` then runs `findSkipped` (second query excluding pdf/xml/zip, attachment names only) for `omitidos`; it returns null on failure instead of failing the scan. Change attachment handling in `processMessage` only — there is no second copy anymore. Per-message failures go to `fallidas` rather than aborting the scan; a `GmailReauthRequiredError` is the one error that is rethrown.
  - Only authorized mail is read: `processMessage` checks the real From (or To/Cc/Bcc) address against the request's list before downloading, and `/download-pdf` only serves messages where `InvoiceCacheService.hasInvoice` is true. Partly failed messages with invoices are saved with `parserVersion` 0 so they can be downloaded but are scanned again.
  - `ScannerService` takes an optional `InvoiceCache` (the controller passes `InvoiceCacheService`; tests construct it without one). The cache is only used when the request has `accountEmail`. `processMessage` returns `cacheable: false` when any Gmail call failed or a PDF read hit `PDF_PARSE_TIMEOUT_MS` (`PdfTimeoutError`, which may be CPU contention), so transient failures are never cached; a PDF over `MAX_PDF_BYTES` is still cached. Bump `PARSER_VERSION` when a parser change should re-read already cached messages.
  - Results never invent `claveAcceso` (it is only the document's own key/UUID/folio); `invoiceKey`/`dedupeInvoices` use it, `supplierRuc + numeroFactura` or (without tax id) `senderEmail + numeroFactura + total`, keeping the XML reading over the PDF one. `readZipInvoiceFiles` enforces `MAX_ZIP_ENTRIES` / `MAX_ZIP_UNCOMPRESSED_BYTES` (also used by `downloadInvoicePDF`).
- `src/gmail.util.ts` — `withRetry` (backoff + jitter on 429/5xx/403 rate-limit/network resets, honours `Retry-After`, `invalid_grant` → `GmailReauthRequiredError`, which controllers map to `409`), `mapWithConcurrency`, `SCAN_CONCURRENCY`, `positiveIntFromEnv`.
- `src/invoice-cache.service.ts` — `InvoiceCacheService`, the Prisma implementation of `InvoiceCache` over the `ProcessedMessage` table (`@@id([accountEmail, direction, messageId])`, cascade-deleted with the `GmailAccount`).
- `src/scan-slots.ts` — `withScanSlot`: at most `MAX_ACTIVE_SCANS` scans per process and `MAX_ACTIVE_SCANS_PER_ACCOUNT` per account (`TooManyScansError` → 429). The controller aborts the scan's `signal` when the client disconnects.
- `src/lifecycle.ts` — `GET /ready` (config + database, for monitoring; Docker keeps using `/health`) and the graceful shutdown on SIGTERM/SIGINT.
- `src/audit-retention.ts` — `purgeOldAuditLogs` / `scheduleAuditRetention` (startup + every 24 h, `AUDIT_RETENTION_DAYS`, default 90); scheduled from `index.ts` only outside `NODE_ENV=test`.
  - `downloadInvoicePDF(...)` — fetches a single attachment by `messageId`/`attachmentId`, transparently unzipping if the target is inside a `.zip` and extracting the requested (or first) PDF.
- `src/accounts.controller.ts` — `AccountsController`, the OAuth connection flow: `login` (returns Google's consent URL), `callback` (exchanges the code, renders a small HTML result page — this is hit by an end user's browser, not an API caller), `list`, `remove`.
- `src/accounts.service.ts` — `AccountsService`, the account/token lifecycle: `getAuthUrl()`, `handleCallback(code, state)` (validates `state`, exchanges the code, upserts the `GmailAccount` row with encrypted tokens), `listAccounts()`, `deleteAccount(email)` (revokes the permission at Google, deletes tokens and invoices, and removes the account from the API keys, revoking keys left without accounts), and `getAuthorizedClient(email)` (decrypts stored credentials into an `OAuth2Client`, and registers a `.on('tokens', ...)` listener so `google-auth-library`'s automatic refresh-before-expiry gets persisted back to the DB, but only while the account still has the refresh token this client was built with, so a scan that started before a reconnection cannot overwrite the new credentials — no manual expiry-checking logic).
- `src/crypto.util.ts` — AES-256-GCM encrypt/decrypt for tokens at rest, keyed by `TOKEN_ENCRYPTION_KEY` (32-byte hex).
- `src/oauth-state.ts` — signs/verifies the OAuth `state` param (HMAC-SHA256, 10-minute TTL, no persistence — reuses `TOKEN_ENCRYPTION_KEY` as the HMAC secret). This is what protects `/auth/google/callback` instead of `x-api-key`, since that endpoint is hit by the end user's browser, not an authenticated caller.
- `src/prisma.ts` — the `PrismaClient` singleton, instantiated with the `@prisma/adapter-pg` driver adapter (Prisma 7 requires an explicit adapter; it no longer reads `DATABASE_URL` from the schema automatically — see "Prisma 7 specifics" below).

Every request needs `accountEmail`. `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`/`GOOGLE_REDIRECT_URI` are env-only now — no per-request override.

### OAuth client typing

`googleapis` bundles its own nested copy of `google-auth-library` (a different version than what you'd get installing `google-auth-library` standalone). Always type Gmail-auth values as `Auth.OAuth2Client` via `import { google, Auth } from 'googleapis'` — never add `google-auth-library` as a direct dependency and import `OAuth2Client` from it, that produces two structurally-incompatible `OAuth2Client` types and `google.gmail({ auth })` fails to typecheck.

### Prisma 7 specifics

This project is on Prisma 7, which changed several defaults from Prisma 5/6:
- `datasource.url` in `prisma/schema.prisma` is no longer allowed — the connection string lives in `prisma.config.ts` (`datasource.url: process.env.DATABASE_URL`), used by the CLI (`migrate dev`/`migrate deploy`/`generate`).
- `PrismaClient` no longer reads `DATABASE_URL` implicitly; it must be constructed with an explicit driver `adapter` (`src/prisma.ts` uses `@prisma/adapter-pg`).
- The generator is pinned to `provider = "prisma-client-js"` (not the newer `"prisma-client"`), so the client still generates into `node_modules/@prisma/client` and imports as `from '@prisma/client'` — this avoids the new generator's TS-source output, which would violate `tsconfig.json`'s `rootDir: "./src"`.
- The query engine is WASM-based (bundled in the generated client), so no `binaryTargets` are needed in the schema for the app to run cross-platform; only the CLI's native schema-engine binary (used by `migrate deploy`) is platform-specific, and it's downloaded automatically for whatever platform runs `pnpm install`.

### Attachment parsing priority

For a given message, XML is preferred over PDF when both are present (XML is exact; PDF data is read from its text with rules, which is less reliable). The flow per message:
1. If a ZIP attachment exists, decompress in memory (`adm-zip`) and look for XML/PDF inside.
2. If an XML is found (loose or inside the ZIP), parse it with `parseXMLInvoice` — a format-detecting parser (via `findDeepValue`/`getText` helpers) covering Chile DTE, Peru/Colombia UBL, Mexico CFDI, and Ecuador SRI (including CDATA-wrapped envelopes), with a generic fallback.
   `UnsupportedDocumentError` (withholdings, delivery/debit notes, payments…) sends the document to `fallidas` as `NOT_AN_INVOICE_ERROR: <type>`.
3. Each PDF (loose or inside the ZIP) that is not the printed copy of an XML already read (`fileStem`, `isSameInvoice`) is read locally by `src/pdf-invoice.parser.ts` — no AI, no network: `extractPdfText` (pdf.js via `pdf-parse` v2, run in a `worker_thread` that is terminated after `PDF_PARSE_TIMEOUT_MS`, because pdf.js never yields to the event loop and a main-thread timer could not stop it; the worker source is an inline JS string so it also runs under ts-jest) gets the text layer and throws `PdfNoTextError` for scanned images, or `PdfTooLargeError` over `MAX_PDF_BYTES` / `PDF_PARSE_TIMEOUT_MS`; above `MAX_PDF_PAGES` it reads only pages 1, 2, n-1 and n (`pagesToRead`); `parseInvoiceText` detects an Ecuador SRI RIDE (fields cross-checked against the 49-digit clave de acceso, módulo 11) or falls back to a generic extractor for US/EU/Chinese commercial invoices (labelled amounts, `1,234.56`/`1.234,56`, dates, tax IDs, currency). Results carry `origen: 'pdf'` and `needsReview: true` when the total is missing or ≠ subtotal + iva (>1%). A PDF goes to `facturas` only if `hasMinimumInvoiceFields` (total + RUC/name/number); otherwise `fallidas` gets `PDF_NO_TEXT_ERROR`, `PDF_MISSING_FIELDS_ERROR` or `Failed to read PDF: …`.
4. XML results go through `cleanParsedData` and carry `origen: 'xml'` and `tipoDocumento` (PDFs with a valid clave de acceso carry it too; `'notaCredito'` for UBL `CreditNote`, SRI `notaCredito`, DTE 61 and CFDI type `E`; otherwise `'factura'`). Credit-note totals stay positive.

### Testing approach

Controller tests that import the real `app` must also mock `../api-keys.service.js` (`ApiKeysService.verifyKey`) and `../prisma.js` (`auditLog.create`), because the auth and audit middleware touch the DB. `security.test.ts` covers scope/admin/validation/audit/headers; `rate-limit.test.ts` sets `RATE_LIMIT_SCAN` *before* `require`-ing the app since limits are read at load.

Tests mock `googleapis` (`google.gmail`, `google.auth.OAuth2`) — no live network calls or real credentials are used in the suite. `src/tests/accounts.service.test.ts` additionally mocks `../prisma.js` with a plain object of `jest.fn()`s for `gmailAccount.findUnique/findMany/upsert/update/delete` (no real DB in tests). Controller-level tests (`scanner.controller.test.ts`, `accounts.controller.test.ts`) import the real `app` from `src/index.ts` and mock the service layer (`../scanner.service.js`, `../accounts.service.js`) with `jest.requireActual` spread in for the error classes (`AccountNotFoundError`, `InvalidOAuthStateError`), so `instanceof` checks in the controllers still work against mocked rejections.

`persistence.db.test.ts` runs against a real PostgreSQL and is skipped unless `TEST_DATABASE_URL` points to a migrated database (CI sets it); run it when touching Prisma queries or raw SQL.

`pnpm test` runs Jest with `node --experimental-vm-modules` because pdf.js loads its worker with a dynamic `import()`; run single files through it (`pnpm test src/tests/pdf-invoice.parser.test.ts`) rather than `pnpm exec jest`. `pdf-invoice.parser.test.ts` builds tiny real PDFs in memory to test `extractPdfText` and uses plain-text fixtures for the field rules. `scanner.service.test.ts` mocks only `extractPdfText` (its tests use fake timers) and lets `parseInvoiceText` run for real.

`src/tests/scanner.service.test.ts` is organized by concern: per-country XML parsing, ZIP/XML-vs-PDF prioritization, Gmail query construction, pagination/truncation, error collection into `fallidas`, and `downloadInvoicePDF` (including the ZIP-extraction and XML→PDF attachment-swap edge cases). `jest.config.js` maps `.js`-suffixed imports back to `.ts` for `ts-jest`, since `tsconfig.json` targets `NodeNext` module resolution (imports use `.js` extensions in source even though the files are `.ts`).

## Deployment

The `image` job of `.github/workflows/test.yml` publishes `ghcr.io/noface-00/servfacgmail` (`latest` + commit SHA) on every push to `main` that passes the tests; Dokploy pulls it.

Deployed via a multi-stage `Dockerfile` (builder compiles TypeScript, runner installs only production deps) to Dokploy. Both stages copy `prisma.config.ts` and `prisma/` and run `pnpm install --frozen-lockfile` *before* anything else, because `postinstall: prisma generate` needs the schema present. The container's `CMD` runs `pnpm exec prisma migrate deploy` before `exec node dist/index.js`, since `DATABASE_URL` is a Dokploy runtime env var, not available at build time. See the "Despliegue en Dokploy" section of `README.md` for the full list of required environment variables (`SERVICE_API_KEY` (master key), `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `DATABASE_URL`, `TOKEN_ENCRYPTION_KEY`).

## Roadmap / known gaps

`docs/roadmap_mejoras.md` tracks the improvement plan with completion status. All items are done or discarded: `correlationId`, retries, concurrency, the processed-message cache, PDF/ZIP limits, dedupe, the XML-vs-PDF `resumen` and audit-log retention are done. The Gemini-specific items are obsolete since PDF reading is local.
