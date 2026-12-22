import {
  extractPdfText,
  findDate,
  hasMinimumInvoiceFields,
  isValidClaveAcceso,
  parseAmount,
  MAX_PDF_BYTES,
  pagesToRead,
  parseInvoiceText,
  PdfNoTextError,
  PdfTooLargeError,
  UnsupportedDocumentError,
} from '../pdf-invoice.parser.js';

/** Builds a minimal one-page PDF with one text line per entry (Helvetica, WinAnsi). */
function makePdf(lines: string[]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/g, m => '\\' + m);
  const content = lines.length
    ? 'BT /F1 11 Tf 14 TL 50 780 Td ' + lines.map(l => `(${esc(l)}) Tj T*`).join(' ') + ' ET'
    : '';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out +=
    `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
    offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

/** Builds a PDF with one page per entry, each page holding a single text line. */
function makeMultiPagePdf(pageLines: string[]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/g, m => '\\' + m);
  const n = pageLines.length;
  // 1 catalog, 2 pages, 3 font, then per page: page object + content stream
  const pageObj = (i: number) => 4 + i * 2;
  const objs: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageLines.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] /Count ${n} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  pageLines.forEach((line, i) => {
    const content = `BT /F1 11 Tf 50 780 Td (${esc(line)}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Contents ${pageObj(i) + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out +=
    `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
    offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

const CLAVE = '1503202601179001234500120010010000123451234567815';

const RIDE_TEXT = `COMERCIAL ANDINA S.A.
Dirección Matriz: Av. Amazonas N34-12, Quito
Dirección Sucursal: Av. Amazonas N34-12, Quito
OBLIGADO A LLEVAR CONTABILIDAD: SI
R.U.C.: 1790012345001
FACTURA
No. 001-001-000012345
NÚMERO DE AUTORIZACIÓN
${CLAVE}
FECHA Y HORA DE AUTORIZACIÓN: 15/03/2026 10:20:31
AMBIENTE: PRODUCCIÓN
EMISIÓN: NORMAL
CLAVE DE ACCESO
${CLAVE.slice(0, 25)} ${CLAVE.slice(25)}
Razón Social / Nombres y Apellidos: JUAN PEREZ
Identificación: 0912345678001
Fecha Emisión: 15/03/2026
Cod. Principal Cant. Descripción Precio Unitario Descuento Precio Total
SRV-01 2.00 Servicio de soporte técnico 40.00 0.00 80.00
PRD-07 1.00 Licencia anual 25.000000 5.00 20.00
SUBTOTAL 15% 100.00
SUBTOTAL 0% 0.00
SUBTOTAL NO OBJETO DE IVA 0.00
SUBTOTAL SIN IMPUESTOS 100.00
DESCUENTO 5.00
IVA 15% 15.00
VALOR TOTAL 115.00`;

const US_TEXT = `ACME Widgets LLC
123 Main Street, Austin, TX 78701
EIN: 12-3456789
INVOICE
Invoice No: INV-2026-0042
Invoice Date: 03/05/2026
Bill To:
Globex Corporation
742 Evergreen Terrace
Description Qty Unit Price Amount
Widget A 10 $100.00 $1,000.00
Widget B 2 $117.28 $234.56
Subtotal $1,234.56
Sales Tax (8.25%) $101.85
Total Due $1,336.41`;

const CHINA_TEXT = `COMMERCIAL INVOICE
Seller: Shenzhen Bright Electronics Co., Ltd.
USCC: 91440300MA5FXXXX1A
Buyer: Importadora del Pacifico S.A.
Invoice No.: SZB20260311
Date: Mar. 11, 2026
Currency: USD
Item Description Qty Unit Price Amount
1 LED Panel 60x60 500 PCS 12.50 6,250.00
Total Quantity: 500 PCS
TOTAL AMOUNT: USD 6,250.00`;

const EU_TEXT = `Müller Maschinenbau GmbH
Industriestraße 5, 80331 München
USt-IdNr.: DE123456789
Rechnung
Rechnungsnummer: RE-2026-117
Rechnungsdatum: 05.03.2026
Kunde: Beispiel AG
Pos. Beschreibung Menge Einzelpreis Gesamt
1 Ersatzteil 3 400,00 € 1.200,00 €
Nettobetrag 1.200,00 €
MwSt. 19% 228,00 €
Gesamtbetrag 1.428,00 €`;

describe('pdf-invoice.parser', () => {
  describe('parseAmount', () => {
    it.each([
      ['1,234.56', 1234.56],
      ['1.234,56', 1234.56],
      ['1 234,56', 1234.56],
      ['$1,000,000', 1000000],
      ['1.234', 1234],
      ['12,5', 12.5],
      ['100', 100],
      ['25.000000', 25],
      ['-15.00', -15],
    ])('parses %s', (raw, expected) => {
      expect(parseAmount(raw)).toBe(expected);
    });

    it('honours the decimal hint', () => {
      expect(parseAmount('1.500', '.')).toBe(1.5);
    });

    it('returns undefined without digits', () => {
      expect(parseAmount('abc')).toBeUndefined();
    });
  });

  describe('findDate', () => {
    it.each([
      ['2026-03-05', false, '2026-03-05'],
      ['05.03.2026', true, '2026-03-05'],
      ['05/03/2026', false, '2026-03-05'],
      ['03/05/2026', true, '2026-03-05'],
      ['25/03/2026', true, '2026-03-25'],
      ['Mar. 11, 2026', false, '2026-03-11'],
      ['5 March 2026', false, '2026-03-05'],
      ['15 de marzo de 2026', false, '2026-03-15'],
      ['2026年3月5日', false, '2026-03-05'],
    ])('reads %s', (raw, monthFirst, expected) => {
      expect(findDate(raw, monthFirst)).toBe(expected);
    });

    it('rejects impossible dates', () => {
      expect(findDate('31/02/2026')).toBeUndefined();
    });
  });

  describe('isValidClaveAcceso', () => {
    it('accepts a clave with a correct módulo 11 digit', () => {
      expect(isValidClaveAcceso(CLAVE)).toBe(true);
    });

    it('rejects a wrong check digit', () => {
      expect(isValidClaveAcceso(CLAVE.slice(0, 48) + '0')).toBe(false);
    });
  });

  describe('Ecuador RIDE', () => {
    const data = parseInvoiceText(RIDE_TEXT);

    it('takes RUC, number and date from the clave de acceso', () => {
      expect(data).toMatchObject({
        claveAcceso: CLAVE,
        supplierRuc: '1790012345001',
        numeroFactura: '001-001-000012345',
        fechaEmision: '2026-03-15',
        moneda: 'USD',
        origen: 'pdf',
      });
    });

    it('reads the issuer name, not the buyer', () => {
      expect(data.supplierName).toBe('COMERCIAL ANDINA S.A.');
    });

    it('reads the totals block', () => {
      expect(data).toMatchObject({ subtotal: 100, iva: 15, total: 115 });
      expect(data.needsReview).toBeUndefined();
    });

    it('reads detail rows whose amounts add up', () => {
      expect(data.items).toEqual([
        { nombre: 'Servicio de soporte técnico', cantidad: 2, precioUnitario: 40, total: 80 },
        { nombre: 'Licencia anual', cantidad: 1, precioUnitario: 25, total: 20 },
      ]);
    });

    it('falls back to loose text when there is no valid clave', () => {
      const noClave = RIDE_TEXT.split(CLAVE.slice(0, 25)).join('').split(CLAVE).join('');
      const d = parseInvoiceText(noClave);
      expect(d.claveAcceso).toBeUndefined();
      expect(d).toMatchObject({ supplierRuc: '1790012345001', numeroFactura: '001-001-000012345', fechaEmision: '2026-03-15' });
    });
  });

  describe('international invoices', () => {
    it('reads a US invoice', () => {
      expect(parseInvoiceText(US_TEXT)).toEqual({
        supplierRuc: '12-3456789',
        supplierName: 'ACME Widgets LLC',
        numeroFactura: 'INV-2026-0042',
        fechaEmision: '2026-03-05',
        subtotal: 1234.56,
        iva: 101.85,
        total: 1336.41,
        moneda: 'USD',
        origen: 'pdf',
      });
    });

    it('reads a Chinese supplier invoice in English', () => {
      const d = parseInvoiceText(CHINA_TEXT);
      expect(d).toMatchObject({
        supplierRuc: '91440300MA5FXXXX1A',
        supplierName: 'Shenzhen Bright Electronics Co., Ltd.',
        numeroFactura: 'SZB20260311',
        fechaEmision: '2026-03-11',
        total: 6250,
        moneda: 'USD',
      });
      expect(d.needsReview).toBeUndefined();
    });

    it('reads a European invoice with comma decimals', () => {
      expect(parseInvoiceText(EU_TEXT)).toEqual({
        supplierRuc: 'DE123456789',
        supplierName: 'Müller Maschinenbau GmbH',
        numeroFactura: 'RE-2026-117',
        fechaEmision: '2026-03-05',
        subtotal: 1200,
        iva: 228,
        total: 1428,
        moneda: 'EUR',
        origen: 'pdf',
      });
    });

    it('does not take "Total incl. VAT" as the tax amount', () => {
      const d = parseInvoiceText('Foo Ltd\nInvoice No: 77\nNet amount: 100.00\nVAT 20%: 20.00\nTotal incl. VAT: 120.00');
      expect(d).toMatchObject({ subtotal: 100, iva: 20, total: 120 });
    });
  });

  describe('supplier name', () => {
    const invoice = (...lines: string[]) => parseInvoiceText(['INVOICE', 'Invoice Number:', 'INV-7', ...lines, 'Grand Total', '50.00', 'Invoice No: INV-7'].join('\n'));

    it.each([
      ['Beneficiary Account Number: 1234567890'],
      ['Beneficiary Bank: Some Bank'],
      ['Beneficiary Bank: Some Bank PLC'],
      ['Beneficiary Bank Name: Some Bank'],
      ['Beneficiary Address: 1 Main St'],
      ['Beneficiary IBAN: DE00 1234'],
      ['Beneficiary:', 'Account Number: 1234567890'],
    ])('is not taken from bank details (%s)', (...lines) => {
      const d = invoice(...lines);
      expect(d.supplierName).toBeUndefined();
      expect(hasMinimumInvoiceFields(d)).toBe(true);
    });

    it.each([
      [['Beneficiary: ACME LLC'], 'ACME LLC'],
      [['Beneficiary Name: ACME LLC'], 'ACME LLC'],
      [['Beneficiary Account Number: 123456', 'Seller: ACME'], 'ACME'],
      [['Supplier: Bank Street Tools'], 'Bank Street Tools'],
      [['Seller: Account Solutions'], 'Account Solutions'],
    ])('still reads %j', (lines, name) => {
      expect(invoice(...lines).supplierName).toBe(name);
    });
  });

  describe('documents that are not invoices', () => {
    const body = 'ACME LLC\nSubtotal: 50.00\nGrand Total: 50.00';

    it.each([
      ['PROFORMA INVOICE'], ['Proforma Invoice'], ['PRO-FORMA INVOICE'], ['PRO FORMA'], ['Factura proforma'],
      ['Proforma Invoice No. PF-12'], ['Order Confirmation'], ['Order Confirmation No. OC-123'], ['PROFORMA INVOICE\nInvoice No: PF-12'],
    ])('rejects a document titled %j', (title) => {
      expect(() => parseInvoiceText(`${title}\n${body}`)).toThrow(UnsupportedDocumentError);
    });

    it.each([
      ['INVOICE\nInvoice No: 99\nProforma Invoice No: PF-12'],
      ['Invoice No: 99\nProforma Invoice No: PF-12'],
      ['COMMERCIAL INVOICE\nInvoice No: 99\nOrder Confirmation\n123'],
      ['Invoice No: 99\nOrder Confirmation\n123'],
      ['Invoice No: 99\nAs agreed in the proforma invoice of May'],
    ])('keeps an invoice that only mentions one (%j)', (text) => {
      expect(parseInvoiceText(`${text}\n${body}`)).toMatchObject({ numeroFactura: '99', total: 50 });
    });
  });

  describe('needsReview', () => {
    it('flags totals that do not match subtotal + tax', () => {
      const d = parseInvoiceText('Foo Ltd\nInvoice No: 77\nSubtotal 100.00\nTax 10.00\nTotal 150.00');
      expect(d.needsReview).toBe(true);
    });

    it('flags a missing total', () => {
      const d = parseInvoiceText('Foo Ltd\nInvoice No: 77\nThank you for your business');
      expect(d.needsReview).toBe(true);
      expect(hasMinimumInvoiceFields(d)).toBe(false);
    });
  });

  describe('extractPdfText', () => {
    // The first worker loads pdf.js from a cold disk/compile cache (fresh install, CI), which can
    // take longer than Jest's default 5 s; the later tests reuse the warm cache.
    it('extracts the text layer of a real PDF', async () => {
      const text = await extractPdfText(makePdf(['ACME Widgets LLC', 'Invoice No: INV-1', 'Total: $1,234.56']));
      expect(text).toBe('ACME Widgets LLC\nInvoice No: INV-1\nTotal: $1,234.56');
      expect(parseInvoiceText(text)).toMatchObject({ numeroFactura: 'INV-1', total: 1234.56 });
    }, 30_000);

    it('throws PdfNoTextError for a PDF without text (scanned)', async () => {
      await expect(extractPdfText(makePdf([]))).rejects.toBeInstanceOf(PdfNoTextError);
    });

    it('rejects data that is not a PDF', async () => {
      await expect(extractPdfText(Buffer.from('not a pdf'))).rejects.toThrow();
    });

    it('rejects a PDF over MAX_PDF_BYTES without parsing it', async () => {
      await expect(extractPdfText(Buffer.alloc(MAX_PDF_BYTES + 1))).rejects.toBeInstanceOf(PdfTooLargeError);
    });

    it('reads only the first two and last two pages of a long PDF', async () => {
      const pages = Array.from({ length: 8 }, (_, i) => `Page number ${i + 1} of the invoice document`);
      const text = await extractPdfText(makeMultiPagePdf(pages));
      for (const p of [1, 2, 7, 8]) expect(text).toContain(`Page number ${p} of`);
      for (const p of [3, 4, 5, 6]) expect(text).not.toContain(`Page number ${p} of`);
    });

    it('kills a slow read after PDF_PARSE_TIMEOUT_MS (pdf.js blocks its thread, so it runs in a worker)', async () => {
      // Limits are read at module load: load a fresh copy with a tiny timeout and no page cap.
      Object.assign(process.env, { PDF_PARSE_TIMEOUT_MS: '50', MAX_PDF_PAGES: '5000' });
      let parser!: typeof import('../pdf-invoice.parser.js');
      jest.isolateModules(() => { parser = require('../pdf-invoice.parser.js'); });
      delete process.env.PDF_PARSE_TIMEOUT_MS;
      delete process.env.MAX_PDF_PAGES;

      // ~1 s to read in full on a laptop.
      const slowPdf = makeMultiPagePdf(Array.from({ length: 3000 }, (_, i) => `Page number ${i + 1}`));
      const startedAt = Date.now();
      await expect(parser.extractPdfText(slowPdf)).rejects.toBeInstanceOf(parser.PdfTimeoutError);
      expect(Date.now() - startedAt).toBeLessThan(500);
    });

    it('reads every page of a short PDF', async () => {
      const pages = Array.from({ length: 3 }, (_, i) => `Page number ${i + 1} of the invoice document`);
      const text = await extractPdfText(makeMultiPagePdf(pages));
      for (const p of [1, 2, 3]) expect(text).toContain(`Page number ${p} of`);
    });
  });

  describe('pagesToRead', () => {
    it('reads every page up to the limit', () => {
      expect(pagesToRead(1, 6)).toBeUndefined();
      expect(pagesToRead(6, 6)).toBeUndefined();
    });

    it('reads the first two and last two pages above the limit', () => {
      expect(pagesToRead(7, 6)).toEqual([1, 2, 6, 7]);
      expect(pagesToRead(200, 6)).toEqual([1, 2, 199, 200]);
    });

    it('never repeats pages when the limit is tiny', () => {
      expect(pagesToRead(3, 1)).toEqual([1, 2, 3]);
    });
  });
});
