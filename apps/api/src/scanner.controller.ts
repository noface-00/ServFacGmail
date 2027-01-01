import { Request, Response } from 'express';
import { ScannerService, PdfNotFoundError, ScanRequest, ScanSentRequest, ScanResult } from './scanner.service.js';
import { AccountsService, AccountNotFoundError } from './accounts.service.js';
import { InvoiceCacheService } from './invoice-cache.service.js';
import { GmailReauthRequiredError } from './gmail.util.js';
import { TooManyScansError, withScanSlot } from './scan-slots.js';

/** Maps the account/auth errors every handler shares to 404/409, anything else to 500. */
function sendError(res: Response, error: any, userMessage: string, logLabel: string): void {
  if (error instanceof AccountNotFoundError) {
    res.status(404).json({
      userMessage: 'La cuenta de Gmail solicitada no está conectada. Conéctela primero mediante /auth/google/login.',
      technicalError: error.message,
    });
    return;
  }
  if (error instanceof GmailReauthRequiredError) {
    // Google revoked or expired the refresh token: the account must be connected again.
    res.status(409).json({
      userMessage: 'La autorización de Gmail expiró o fue revocada. Vuelva a conectar la cuenta mediante /auth/google/login.',
      technicalError: error.message,
    });
    return;
  }
  if (error instanceof TooManyScansError) {
    res.setHeader('Retry-After', '15');
    res.status(429).json({
      userMessage: 'Hay demasiados escaneos en curso. Intente de nuevo en unos segundos.',
      technicalError: error.message,
    });
    return;
  }
  if (error instanceof PdfNotFoundError) {
    res.status(404).json({
      userMessage: 'No se encontró el PDF de esa factura. Si el correo tiene varios, indique su nombre en filename.',
      technicalError: error.message,
    });
    return;
  }
  console.error(`${logLabel}:`, error);
  res.status(500).json({ userMessage, technicalError: error.message || String(error) });
}

interface ScanHandlerConfig {
  field: 'supplierEmails' | 'clientEmails';
  /** Spanish noun for the error messages ("proveedores" / "clientes"). */
  who: string;
  /** Log label ("scan" / "sent scan"). */
  label: string;
  errorMessage: string;
  run: (request: ScanRequest & ScanSentRequest) => Promise<ScanResult>;
}

export class ScannerController {
  private scannerService: ScannerService;
  private accountsService: AccountsService;
  private invoiceCache = new InvoiceCacheService();

  constructor() {
    this.scannerService = new ScannerService(this.invoiceCache);
    this.accountsService = new AccountsService();
  }

  private makeScanHandler(config: ScanHandlerConfig) {
    const { field, who, label } = config;
    return async (req: Request, res: Response): Promise<void> => {
      const disconnected = new AbortController();
      if (res.destroyed) disconnected.abort(); // it left while the key was being checked
      res.on('close', () => {
        if (!res.writableFinished) disconnected.abort();
      });
      try {
        const { sinceDate } = req.body;
        // Lowercase once: the cache rows reference GmailAccount.email, which is stored lowercase.
        const accountEmail = req.body.accountEmail?.trim().toLowerCase();
        const emails = req.body[field];

        if (!accountEmail) {
          res.status(400).json({
            userMessage: 'Cuenta de Gmail no especificada.',
            technicalError: 'Missing required parameter: accountEmail',
          });
          return;
        }

        if (!sinceDate) {
          res.status(400).json({
            userMessage: 'Fecha de inicio (sinceDate) no proporcionada.',
            technicalError: 'Missing required parameter: sinceDate is mandatory',
          });
          return;
        }

        if (!emails) {
          res.status(400).json({
            userMessage: `Lista de correos de ${who} no proporcionada.`,
            technicalError: `Missing required parameter: ${field} must be provided in the body`,
          });
          return;
        }
        if (!Array.isArray(emails)) {
          res.status(400).json({
            userMessage: `Lista de correos de ${who} no válida.`,
            technicalError: `Invalid parameter: ${field} must be an array of strings`,
          });
          return;
        }

        const authClient = await this.accountsService.getAuthorizedClient(accountEmail);

        console.log(`Starting ${label.toLowerCase()} for ${emails.length} ${who}...`);
        const { facturas, fallidas, truncated, cached, resumen, omitidos } = await withScanSlot(accountEmail, () => config.run({
          authClient,
          [field]: emails,
          sinceDate,
          accountEmail,
          signal: disconnected.signal,
        } as ScanRequest & ScanSentRequest));
        console.log(`${label} completed. Found ${facturas.length} valid invoice attachments, ${fallidas.length} failures.`, resumen ?? '');

        res.status(200).json({ facturas, count: facturas.length, fallidas, truncated, cached, resumen, omitidos });
      } catch (error: any) {
        if (disconnected.signal.aborted) {
          console.log(`${label} cancelled: the client disconnected`);
          return;
        }
        sendError(res, error, config.errorMessage, `${label} execution error`);
      }
    };
  }

  public scan = this.makeScanHandler({
    field: 'supplierEmails',
    who: 'proveedores',
    label: 'Scan',
    errorMessage: 'Ocurrió un error al escanear la bandeja de entrada. Por favor, intente de nuevo más tarde.',
    run: (request) => this.scannerService.scan(request),
  });

  public scanSent = this.makeScanHandler({
    field: 'clientEmails',
    who: 'clientes',
    label: 'Sent scan',
    errorMessage: 'Ocurrió un error al escanear los correos enviados. Por favor, intente de nuevo más tarde.',
    run: (request) => this.scannerService.scanSent(request),
  });

  public downloadPDF = async (req: Request, res: Response): Promise<void> => {
    try {
      const queryOrBody = { ...req.query, ...req.body };
      const { messageId, attachmentId, accountEmail, filename } = queryOrBody as any;

      // Basic validation
      if (!messageId || !attachmentId) {
        res.status(400).json({
          userMessage: 'Parámetros messageId o attachmentId no proporcionados.',
          technicalError: 'Missing required parameters: messageId and attachmentId must be provided in query parameters or body',
        });
        return;
      }
      if (!accountEmail) {
        res.status(400).json({
          userMessage: 'Cuenta de Gmail no especificada.',
          technicalError: 'Missing required parameter: accountEmail',
        });
        return;
      }

      const authClient = await this.accountsService.getAuthorizedClient(accountEmail);

      // Only messages where a scan found an invoice: an id alone must not open any other mail.
      if (!(await this.invoiceCache.hasInvoice(accountEmail.trim().toLowerCase(), messageId))) {
        res.status(404).json({
          userMessage: 'No hay una factura escaneada en ese mensaje. Escanee primero los correos de la empresa.',
          technicalError: 'No scanned invoice found for this messageId and accountEmail',
        });
        return;
      }

      console.log(`Downloading PDF for messageId: ${messageId}, attachmentId: ${attachmentId}...`);
      const result = await this.scannerService.downloadInvoicePDF({
        gmailMessageId: messageId,
        gmailAttachmentId: attachmentId,
        authClient,
        targetPdfFilename: filename,
      });

      console.log(`Successfully retrieved PDF attachment: ${result.filename}`);

      res.attachment(result.filename); // RFC 5987: survives non-Latin-1 names and quotes
      res.setHeader('Content-Type', result.mimeType);
      res.status(200).send(result.buffer);
    } catch (error: any) {
      sendError(res, error, 'Ocurrió un error al intentar descargar el archivo PDF.', 'Download PDF execution error');
    }
  };
}
