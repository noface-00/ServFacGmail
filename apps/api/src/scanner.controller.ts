import { Request, Response } from 'express';
import { ScannerService, ScanRequest, ScanSentRequest, ScanResult } from './scanner.service.js';
import { AccountsService, AccountNotFoundError } from './accounts.service.js';
import { InvoiceCacheService } from './invoice-cache.service.js';
import { GmailReauthRequiredError } from './gmail.util.js';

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
  console.error(`${logLabel}:`, error);
  res.status(500).json({ userMessage, technicalError: error.message || String(error) });
}

interface ScanHandlerConfig {
  field: 'supplierEmails' | 'clientEmails';
  envVar: string;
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

  constructor() {
    this.scannerService = new ScannerService(new InvoiceCacheService());
    this.accountsService = new AccountsService();
  }

  private makeScanHandler(config: ScanHandlerConfig) {
    const { field, envVar, who, label } = config;
    return async (req: Request, res: Response): Promise<void> => {
      try {
        const { sinceDate, q } = req.body;
        // Lowercase once: the cache rows reference GmailAccount.email, which is stored lowercase.
        const accountEmail = req.body.accountEmail?.trim().toLowerCase();
        let emails = req.body[field];

        if (!accountEmail) {
          res.status(400).json({
            userMessage: 'Cuenta de Gmail no especificada.',
            technicalError: 'Missing required parameter: accountEmail',
          });
          return;
        }

        if (!q) {
          if (!sinceDate) {
            res.status(400).json({
              userMessage: 'Fecha de inicio (sinceDate) no proporcionada.',
              technicalError: 'Missing required parameter: sinceDate is mandatory',
            });
            return;
          }

          if (!emails) {
            const envEmails = process.env[envVar];
            if (envEmails) {
              emails = envEmails.split(',').map((email) => email.trim());
            } else {
              res.status(400).json({
                userMessage: `Lista de correos de ${who} no proporcionada.`,
                technicalError: `Missing parameter: ${field} must be provided in the body or configured in the environment variable ${envVar}`,
              });
              return;
            }
          } else if (!Array.isArray(emails)) {
            res.status(400).json({
              userMessage: `Lista de correos de ${who} no válida.`,
              technicalError: `Invalid parameter: ${field} must be an array of strings`,
            });
            return;
          }
        }

        const authClient = await this.accountsService.getAuthorizedClient(accountEmail);

        console.log(`Starting ${label.toLowerCase()}${q ? ` with query "${q}"` : ` for ${emails?.length || 0} ${who}`}...`);
        const { facturas, fallidas, truncated, cached, resumen } = await config.run({
          authClient,
          [field]: emails,
          sinceDate,
          q,
          accountEmail,
        } as ScanRequest & ScanSentRequest);
        console.log(`${label} completed. Found ${facturas.length} valid invoice attachments, ${fallidas.length} failures.`, resumen ?? '');

        res.status(200).json({ facturas, count: facturas.length, fallidas, truncated, cached, resumen });
      } catch (error: any) {
        sendError(res, error, config.errorMessage, `${label} execution error`);
      }
    };
  }

  public scan = this.makeScanHandler({
    field: 'supplierEmails',
    envVar: 'SUPPLIER_EMAILS',
    who: 'proveedores',
    label: 'Scan',
    errorMessage: 'Ocurrió un error al escanear la bandeja de entrada. Por favor, intente de nuevo más tarde.',
    run: (request) => this.scannerService.scan(request),
  });

  public scanSent = this.makeScanHandler({
    field: 'clientEmails',
    envVar: 'CLIENT_EMAILS',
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
