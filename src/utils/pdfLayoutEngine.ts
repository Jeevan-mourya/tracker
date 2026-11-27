/**
 * @module pdfLayoutEngine
 * @classification Non-Flight-Critical Ground Support Software
 * @origin Indigenous Clean-Room TypeScript Implementation
 * @standard IS/ISO/IEC 17025:2017 Cl. 7.8.2.1; A4 Technical Report Typography
 * @req REQ-MET-006
 * @determinism 100% Deterministic (WinAnsi ASCII Sanitizer; Non-Overlapping Footer Layout)
 * @units Typography: pt (1/72 in) | Page: A4 (595.28 x 841.89 pt)
 */
import {
  PDFDocument,
  PDFFont,
  PDFImage,
  PDFPage,
  RGB,
  StandardFonts,
  rgb,
} from 'pdf-lib';

/**
 * Reusable Flow-Based Pagination Engine for Official Word-Style Technical PDFs
 *
 * Page Standard: A4 (595.28 x 841.89 pt), 1-inch (72 pt) left/right margins,
 * 64 pt top/bottom margins, pure #FFFFFF white paper, crisp black Helvetica (Arial-metric)
 * typography, zero dark boxes, zero rounded pill badges, automatic word wrapping,
 * orphan/widow protection, multi-page repeating-header tables, aspect-safe figure grids,
 * and two-pass running headers/footers ("Page X of Y").
 */

export const A4_WIDTH_PT = 595.28;
export const A4_HEIGHT_PT = 841.89;
export const MARGIN_X_PT = 72; // 1 inch left/right
export const MARGIN_TOP_PT = 64;
export const MARGIN_BOTTOM_PT = 64;
export const CONTENT_WIDTH_PT = A4_WIDTH_PT - MARGIN_X_PT * 2; // 451.28 pt

// Strict official Word white-paper monochrome palette
export const WORD_COLORS = {
  white: rgb(1, 1, 1),
  black: rgb(0, 0, 0),
  textDark: rgb(0.067, 0.067, 0.067), // #111111
  ruleDark: rgb(0.2, 0.2, 0.2), // #333333
  chromeGray: rgb(0.333, 0.333, 0.333), // #555555
  borderLight: rgb(0.8, 0.8, 0.8), // #CCCCCC
  headerTint: rgb(0.949, 0.949, 0.949), // #F2F2F2
  zebraTint: rgb(0.98, 0.98, 0.98), // #FAFAFA
  hairline: rgb(0.75, 0.75, 0.75), // #BFBFBF
};

export interface WordTableColumn {
  header: string;
  width: number;
  align?: 'left' | 'right' | 'center';
  mono?: boolean;
}

export interface WordTableConfig {
  columns: WordTableColumn[];
  rows: string[][];
  caption?: string;
  fontSize?: number;
  headerFontSize?: number;
  rowPaddingY?: number;
}

export interface WordFigureInput {
  dataUrl: string;
  figureNumber: string; // e.g., "Figure 5.1"
  title: string;
  caption?: string;
  metaLine?: string; // e.g., "Frame 142 | t = 0.1420 s | Video Keyframe"
}

export interface WordChromeConfig {
  documentTitle: string;
  testId: string;
  classification: string;
  revision?: string;
  generatedDateTime: string;
  /** Optional user-configured organization or custom footer label */
  footerLabel?: string;
  /** Optional release version string (from package.json) stamped in running footer */
  softwareVersion?: string;
  /** Optional software classification statement (e.g. Non-Flight-Critical Ground Support Software) */
  softwareClassification?: string;
  skipFirstPageHeader?: boolean;
  skipFirstPageFooter?: boolean;
}

/**
 * Builds the neutral left-side running footer string for Official Word-Style PDFs:
 * - If footerLabel is set: `<footerLabel> | Generated: YYYY-MM-DD HH:MM`
 * - Else if testId is set: `Test ID: <testId> | Generated: YYYY-MM-DD HH:MM`
 * - Else: `Generated: YYYY-MM-DD HH:MM`
 * When `softwareVersion` is provided, appends ` | v<softwareVersion>`.
 */
export function formatWordFooterLeft(
  chrome: Pick<WordChromeConfig, 'footerLabel' | 'testId' | 'generatedDateTime' | 'softwareVersion'>
): string {
  const rawTs = sanitizeWinAnsiAscii(chrome.generatedDateTime || '').trim();
  const isIst = /\+05:30\s*\(IST\)/i.test(rawTs);
  const ts = isIst
    ? rawTs
    : rawTs.replace(/\s*UTC$/i, '').slice(0, 16).trim();
  const rawLabel = sanitizeWinAnsiAscii(chrome.footerLabel || '').trim();
  const rawTestId = sanitizeWinAnsiAscii(chrome.testId || '').trim();
  const label = rawLabel.length > 34 ? `${rawLabel.slice(0, 31)}...` : rawLabel;
  const testId = rawTestId.length > 26 ? `${rawTestId.slice(0, 23)}...` : rawTestId;
  const ver = sanitizeWinAnsiAscii(chrome.softwareVersion || '').replace(/^v/i, '').trim();
  const verSuffix = ver ? ` | v${ver}` : '';
  if (label) {
    return `${label} | Generated: ${ts}${verSuffix}`;
  }
  if (testId) {
    return `Test ID: ${testId} | Generated: ${ts}${verSuffix}`;
  }
  return `Generated: ${ts}${verSuffix}`;
}

/**
 * Strict WinAnsi / ASCII sanitizer for pdf-lib StandardFonts.
 * Converts all Greek, mathematical, and Unicode glyphs into clean ASCII equivalents
 * so pdf-lib never throws an encoding error regardless of user input or telemetry units.
 */
export function sanitizeWinAnsiAscii(input: string | number | null | undefined): string {
  if (input === null || input === undefined) return '';
  const str = String(input);

  // Multi-character / exact scientific replacements first
  const preNormalized = str
    .replace(/±/g, '+/-')
    .replace(/1σ|1-σ/g, '1-Sigma')
    .replace(/2σ|2-σ/g, '2-Sigma')
    .replace(/3σ|3-σ/g, '3-Sigma')
    .replace(/Δt/g, 'dt')
    .replace(/Δ/g, 'Delta ')
    .replace(/δ/g, 'delta')
    .replace(/σ/g, 'Sigma')
    .replace(/Σ/g, 'Sigma')
    .replace(/θ/g, 'theta')
    .replace(/Θ/g, 'Theta')
    .replace(/φ/g, 'phi')
    .replace(/Φ/g, 'Phi')
    .replace(/ψ/g, 'psi')
    .replace(/Ψ/g, 'Psi')
    .replace(/ω/g, 'omega')
    .replace(/Ω/g, 'Omega')
    .replace(/α/g, 'alpha')
    .replace(/β/g, 'beta')
    .replace(/γ/g, 'gamma')
    .replace(/λ/g, 'lambda')
    .replace(/π/g, 'pi')
    .replace(/µ|μ/g, 'u')
    .replace(/°/g, ' deg')
    .replace(/×/g, 'x')
    .replace(/÷/g, '/')
    .replace(/≈/g, '~=')
    .replace(/≠/g, '!=')
    .replace(/≤/g, '<=')
    .replace(/≥/g, '>=')
    .replace(/→/g, '->')
    .replace(/←/g, '<-')
    .replace(/↔/g, '<->')
    .replace(/↑/g, 'Up')
    .replace(/↓/g, 'Down')
    .replace(/−|–|—/g, '-')
    .replace(/•|·/g, '|')
    .replace(/…/g, '...')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/²/g, '^2')
    .replace(/³/g, '^3')
    .replace(/\s+deg\b/g, ' deg');

  let out = '';
  for (let i = 0; i < preNormalized.length; i++) {
    const code = preNormalized.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      out += preNormalized[i];
    } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
    } else {
      out += ' ';
    }
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

/**
 * Decodes a data URL (PNG or JPEG) into raw bytes and detected format.
 */
export function decodeImageDataUrl(
  dataUrl: string
): { bytes: Uint8Array; format: 'png' | 'jpg' } | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg);base64,(.+)$/i);
  if (!match) return null;
  const format = match[1].toLowerCase() === 'png' ? 'png' : 'jpg';
  const b64 = match[2];
  try {
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(b64, 'base64');
      return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), format };
    }
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return { bytes, format };
  } catch {
    return null;
  }
}

export class WordPdfDocumentEngine {
  public readonly pdfDoc: PDFDocument;
  public readonly fontRegular: PDFFont;
  public readonly fontBold: PDFFont;
  public readonly fontItalic: PDFFont;
  public readonly fontMono: PDFFont;
  public readonly fontMonoBold: PDFFont;

  private pages: PDFPage[] = [];
  private currentPage: PDFPage;
  private cursorY: number;
  private hasDedicatedCover = false;

  private constructor(
    pdfDoc: PDFDocument,
    fonts: {
      regular: PDFFont;
      bold: PDFFont;
      italic: PDFFont;
      mono: PDFFont;
      monoBold: PDFFont;
    }
  ) {
    this.pdfDoc = pdfDoc;
    this.fontRegular = fonts.regular;
    this.fontBold = fonts.bold;
    this.fontItalic = fonts.italic;
    this.fontMono = fonts.mono;
    this.fontMonoBold = fonts.monoBold;
    this.currentPage = this.createBlankPage();
    this.cursorY = A4_HEIGHT_PT - MARGIN_TOP_PT;
  }

  public static async create(): Promise<WordPdfDocumentEngine> {
    const pdfDoc = await PDFDocument.create();
    const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const italic = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);
    const mono = await pdfDoc.embedFont(StandardFonts.Courier);
    const monoBold = await pdfDoc.embedFont(StandardFonts.CourierBold);
    return new WordPdfDocumentEngine(pdfDoc, {
      regular,
      bold,
      italic,
      mono,
      monoBold,
    });
  }

  private createBlankPage(): PDFPage {
    const page = this.pdfDoc.addPage([A4_WIDTH_PT, A4_HEIGHT_PT]);
    // Pure white paper background
    page.drawRectangle({
      x: 0,
      y: 0,
      width: A4_WIDTH_PT,
      height: A4_HEIGHT_PT,
      color: WORD_COLORS.white,
    });
    this.pages.push(page);
    return page;
  }

  public get pageCount(): number {
    return this.pages.length;
  }

  public get remainingHeight(): number {
    return this.cursorY - MARGIN_BOTTOM_PT;
  }

  public addPage(): void {
    this.currentPage = this.createBlankPage();
    this.cursorY = A4_HEIGHT_PT - MARGIN_TOP_PT;
  }

  /**
   * Orphan/widow protection: breaks to a fresh page if fewer than `requiredPt` remain.
   */
  public ensureSpace(requiredPt: number): void {
    if (this.cursorY - requiredPt < MARGIN_BOTTOM_PT) {
      this.addPage();
    }
  }

  public addVerticalSpace(pt: number): void {
    this.cursorY = Math.max(MARGIN_BOTTOM_PT, this.cursorY - pt);
  }

  /**
   * Measures and wraps text cleanly into lines fitting `maxWidthPt`.
   */
  public wrapText(
    rawText: string,
    font: PDFFont,
    fontSize: number,
    maxWidthPt: number
  ): string[] {
    const text = sanitizeWinAnsiAscii(rawText);
    if (!text) return [];
    const safeWidth = Math.max(12, maxWidthPt);
    const words = text.split(' ');
    const lines: string[] = [];
    let current = '';

    for (const word of words) {
      if (!word) continue;
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, fontSize) <= safeWidth) {
        current = candidate;
      } else {
        if (current) {
          lines.push(current);
          current = '';
        }
        // Handle single ultra-long token (e.g., long file path or identifier)
        if (font.widthOfTextAtSize(word, fontSize) <= safeWidth) {
          current = word;
        } else {
          let chunk = '';
          for (const ch of word) {
            const next = chunk + ch;
            if (font.widthOfTextAtSize(next, fontSize) <= safeWidth) {
              chunk = next;
            } else {
              if (chunk) lines.push(chunk);
              chunk = ch;
            }
          }
          current = chunk;
        }
      }
    }
    if (current) lines.push(current);
    return lines;
  }

  private drawSafeText(
    page: PDFPage,
    text: string,
    opts: {
      x: number;
      y: number;
      size: number;
      font: PDFFont;
      color?: RGB;
    }
  ): void {
    const clean = sanitizeWinAnsiAscii(text);
    if (!clean) return;
    page.drawText(clean, {
      x: opts.x,
      y: opts.y,
      size: opts.size,
      font: opts.font,
      color: opts.color ?? WORD_COLORS.textDark,
    });
  }

  public async addEmbeddedLogo(dataUrl?: string | null): Promise<PDFImage | null> {
    if (!dataUrl) return null;
    return this.embedImageSafe(dataUrl);
  }

  /**
   * Option 1 (Default): Compact Official Word Title Block on Page 1.
   * Pure white paper, crisp black typography, zero dark header boxes.
   */
  public addCompactTitleBlock(params: {
    classification: string;
    documentTitle: string;
    subtitle: string;
    metaRows: Array<[string, string, string, string]>;
    logoImage?: PDFImage | null;
    distributionStatement?: string;
    softwareClassification?: string;
  }): void {
    const page = this.currentPage;

    // Top classification marking line (centered, 8.5 pt bold)
    if (params.classification) {
      const cls = sanitizeWinAnsiAscii(params.classification).toUpperCase();
      const clsW = this.fontBold.widthOfTextAtSize(cls, 8.5);
      this.drawSafeText(page, cls, {
        x: MARGIN_X_PT + (CONTENT_WIDTH_PT - clsW) / 2,
        y: this.cursorY,
        size: 8.5,
        font: this.fontBold,
        color: WORD_COLORS.chromeGray,
      });
      this.cursorY -= 16;
    }

    const headerTopY = this.cursorY;
    let logoReservedW = 0;
    let logoBottomY = headerTopY;

    if (params.logoImage && params.logoImage.width > 0 && params.logoImage.height > 0) {
      const maxLogoW = 76;
      const maxLogoH = 44;
      const scale = Math.min(maxLogoW / params.logoImage.width, maxLogoH / params.logoImage.height);
      const drawW = params.logoImage.width * scale;
      const drawH = params.logoImage.height * scale;
      const drawX = MARGIN_X_PT + CONTENT_WIDTH_PT - drawW;
      const drawY = headerTopY + 10 - drawH;
      page.drawImage(params.logoImage, {
        x: drawX,
        y: drawY,
        width: drawW,
        height: drawH,
      });
      logoReservedW = drawW + 14;
      logoBottomY = drawY - 4;
    }

    const titleWrapW = Math.max(180, CONTENT_WIDTH_PT - logoReservedW);

    // Main Document Title (18 pt Bold #000000, wrapped safely)
    const titleLines = this.wrapText(params.documentTitle, this.fontBold, 18, titleWrapW);
    for (const line of titleLines) {
      this.drawSafeText(page, line, {
        x: MARGIN_X_PT,
        y: this.cursorY,
        size: 18,
        font: this.fontBold,
        color: WORD_COLORS.black,
      });
      this.cursorY -= 22;
    }

    // Subtitle (10 pt Italic #555555)
    if (params.subtitle) {
      const subLines = this.wrapText(params.subtitle, this.fontItalic, 10, titleWrapW);
      for (const line of subLines) {
        this.drawSafeText(page, line, {
          x: MARGIN_X_PT,
          y: this.cursorY,
          size: 10,
          font: this.fontItalic,
          color: WORD_COLORS.chromeGray,
        });
        this.cursorY -= 13;
      }
    }

    if (logoReservedW > 0) {
      this.cursorY = Math.min(this.cursorY, logoBottomY);
    }

    // Crisp 1.0 pt black title rule
    this.cursorY -= 2;
    page.drawLine({
      start: { x: MARGIN_X_PT, y: this.cursorY },
      end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y: this.cursorY },
      thickness: 1.0,
      color: WORD_COLORS.black,
    });
    this.cursorY -= 10;

    // Compact 4-column official Word metadata grid (Label | Value | Label | Value)
    const labelW = 78;
    const valW = (CONTENT_WIDTH_PT - labelW * 2) / 2;
    const rowH = 16;

    for (let r = 0; r < params.metaRows.length; r++) {
      const [l1, v1, l2, v2] = params.metaRows[r];
      const rowTop = this.cursorY;
      const rowBottom = rowTop - rowH;

      // Label cells get ultra-light #F2F2F2 tint; value cells pure white
      page.drawRectangle({
        x: MARGIN_X_PT,
        y: rowBottom,
        width: labelW,
        height: rowH,
        color: WORD_COLORS.headerTint,
      });
      page.drawRectangle({
        x: MARGIN_X_PT + labelW + valW,
        y: rowBottom,
        width: labelW,
        height: rowH,
        color: WORD_COLORS.headerTint,
      });

      // Interior hairline grid
      page.drawRectangle({
        x: MARGIN_X_PT,
        y: rowBottom,
        width: CONTENT_WIDTH_PT,
        height: rowH,
        borderColor: WORD_COLORS.borderLight,
        borderWidth: 0.5,
      });

      const textY = rowBottom + 4.5;
      this.drawSafeText(page, l1, {
        x: MARGIN_X_PT + 4,
        y: textY,
        size: 8.2,
        font: this.fontBold,
        color: WORD_COLORS.textDark,
      });
      this.drawSafeText(page, this.fitSingleLine(v1, this.fontRegular, 8.5, valW - 8), {
        x: MARGIN_X_PT + labelW + 4,
        y: textY,
        size: 8.5,
        font: this.fontRegular,
        color: WORD_COLORS.black,
      });
      this.drawSafeText(page, l2, {
        x: MARGIN_X_PT + labelW + valW + 4,
        y: textY,
        size: 8.2,
        font: this.fontBold,
        color: WORD_COLORS.textDark,
      });
      this.drawSafeText(page, this.fitSingleLine(v2, this.fontRegular, 8.5, valW - 8), {
        x: MARGIN_X_PT + labelW * 2 + valW + 4,
        y: textY,
        size: 8.5,
        font: this.fontRegular,
        color: WORD_COLORS.black,
      });

      this.cursorY = rowBottom;
    }

    this.cursorY -= 8;

    if (params.distributionStatement && params.distributionStatement.trim().length > 0) {
      const distLines = this.wrapText(
        `DISTRIBUTION / HANDLING: ${params.distributionStatement.trim()}`,
        this.fontRegular,
        8.2,
        CONTENT_WIDTH_PT - 14
      );
      const distH = Math.max(18, distLines.length * 11 + 8);
      page.drawRectangle({
        x: MARGIN_X_PT,
        y: this.cursorY - distH,
        width: CONTENT_WIDTH_PT,
        height: distH,
        color: WORD_COLORS.zebraTint,
        borderColor: WORD_COLORS.borderLight,
        borderWidth: 0.5,
      });
      let dy = this.cursorY - 12;
      for (const dl of distLines) {
        this.drawSafeText(page, dl, {
          x: MARGIN_X_PT + 7,
          y: dy,
          size: 8.2,
          font: this.fontRegular,
          color: WORD_COLORS.textDark,
        });
        dy -= 11;
      }
      this.cursorY -= distH + 8;
    } else {
      this.cursorY -= 4;
    }

    if (params.softwareClassification && params.softwareClassification.trim().length > 0) {
      const clsLines = this.wrapText(
        `Software Classification: ${params.softwareClassification.trim()}`,
        this.fontItalic,
        7.8,
        CONTENT_WIDTH_PT
      );
      for (const cl of clsLines) {
        this.drawSafeText(page, cl, {
          x: MARGIN_X_PT,
          y: this.cursorY,
          size: 7.8,
          font: this.fontItalic,
          color: WORD_COLORS.chromeGray,
        });
        this.cursorY -= 10;
      }
      this.cursorY -= 4;
    }
  }

  /**
   * Optional Dedicated Full-Page Formal Cover Page (toggled in Report Builder).
   * Pure white paper with clean rules and structured document control block.
   */
  public addDedicatedCoverPage(params: {
    classification: string;
    documentTitle: string;
    subtitle: string;
    testId: string;
    facility: string;
    author: string;
    reviewer: string;
    testDate: string;
    issuedIstTimestamp?: string;
    softwareVersion?: string;
    activeProfileId?: string;
    analysisModeLabel: string;
    verdictSummary: string;
    programOrContract?: string;
    distributionStatement?: string;
    softwareClassification?: string;
    logoImage?: PDFImage | null;
  }): void {
    this.hasDedicatedCover = true;
    const page = this.currentPage;

    // Top classification marking
    const cls = sanitizeWinAnsiAscii(params.classification || 'UNCLASSIFIED // TECHNICAL REPORT').toUpperCase();
    const clsW = this.fontBold.widthOfTextAtSize(cls, 9.5);
    this.drawSafeText(page, cls, {
      x: MARGIN_X_PT + (CONTENT_WIDTH_PT - clsW) / 2,
      y: A4_HEIGHT_PT - 52,
      size: 9.5,
      font: this.fontBold,
      color: WORD_COLORS.black,
    });

    // Optional Organization Logo / Crest above top double rule
    if (params.logoImage && params.logoImage.width > 0 && params.logoImage.height > 0) {
      const maxW = 110;
      const maxH = 44;
      const scale = Math.min(maxW / params.logoImage.width, maxH / params.logoImage.height);
      const drawW = params.logoImage.width * scale;
      const drawH = params.logoImage.height * scale;
      page.drawImage(params.logoImage, {
        x: MARGIN_X_PT + CONTENT_WIDTH_PT - drawW,
        y: A4_HEIGHT_PT - 104,
        width: drawW,
        height: drawH,
      });
    }

    // Top formal double hairline
    page.drawLine({
      start: { x: MARGIN_X_PT, y: A4_HEIGHT_PT - 110 },
      end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y: A4_HEIGHT_PT - 110 },
      thickness: 1.5,
      color: WORD_COLORS.black,
    });
    page.drawLine({
      start: { x: MARGIN_X_PT, y: A4_HEIGHT_PT - 114 },
      end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y: A4_HEIGHT_PT - 114 },
      thickness: 0.5,
      color: WORD_COLORS.ruleDark,
    });

    // Document type kicker
    this.drawSafeText(page, 'OFFICIAL OPTICAL METROLOGY & TRAJECTORY TECHNICAL REPORT', {
      x: MARGIN_X_PT,
      y: A4_HEIGHT_PT - 142,
      size: 9.5,
      font: this.fontBold,
      color: WORD_COLORS.chromeGray,
    });

    // Main title (22 pt bold on cover)
    let y = A4_HEIGHT_PT - 176;
    const titleLines = this.wrapText(params.documentTitle, this.fontBold, 22, CONTENT_WIDTH_PT);
    for (const line of titleLines) {
      this.drawSafeText(page, line, {
        x: MARGIN_X_PT,
        y,
        size: 22,
        font: this.fontBold,
        color: WORD_COLORS.black,
      });
      y -= 28;
    }

    y -= 6;
    const subLines = this.wrapText(params.subtitle, this.fontItalic, 11, CONTENT_WIDTH_PT);
    for (const line of subLines) {
      this.drawSafeText(page, line, {
        x: MARGIN_X_PT,
        y,
        size: 11,
        font: this.fontItalic,
        color: WORD_COLORS.chromeGray,
      });
      y -= 15;
    }

    y -= 16;
    page.drawLine({
      start: { x: MARGIN_X_PT, y },
      end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y },
      thickness: 0.75,
      color: WORD_COLORS.ruleDark,
    });

    // Executive Certification Box (pure white + light border)
    y -= 28;
    const verdictLines = this.wrapText(params.verdictSummary, this.fontRegular, 10, CONTENT_WIDTH_PT - 24);
    const boxH = 34 + verdictLines.length * 14.5;
    page.drawRectangle({
      x: MARGIN_X_PT,
      y: y - boxH,
      width: CONTENT_WIDTH_PT,
      height: boxH,
      color: WORD_COLORS.zebraTint,
      borderColor: WORD_COLORS.ruleDark,
      borderWidth: 0.75,
    });
    this.drawSafeText(page, 'NABL-141 / JCGM 100 METROLOGY CONFORMITY SUMMARY', {
      x: MARGIN_X_PT + 12,
      y: y - 16,
      size: 9,
      font: this.fontBold,
      color: WORD_COLORS.black,
    });
    let vy = y - 32;
    for (const vl of verdictLines) {
      this.drawSafeText(page, vl, {
        x: MARGIN_X_PT + 12,
        y: vy,
        size: 10,
        font: this.fontRegular,
        color: WORD_COLORS.textDark,
      });
      vy -= 14.5;
    }

    // Formal Document Control Table anchored in lower third of cover
    const coverRows: string[][] = [
      ['Test ID / Trial Code', params.testId],
      ...(params.programOrContract?.trim()
        ? [['Program / Contract Ref.', params.programOrContract.trim()]]
        : []),
      ['Analysis Methodology', params.analysisModeLabel],
      ['Test Facility / Range', params.facility],
      ['Prepared By (Analyst)', params.author],
      ['Reviewed By (Metrology / QA)', params.reviewer],
      ['Test Execution Date', params.testDate],
      ...(params.issuedIstTimestamp?.trim()
        ? [['Report Issue Timestamp (IST)', params.issuedIstTimestamp.trim()]]
        : []),
      ...(params.softwareVersion?.trim() || params.activeProfileId?.trim()
        ? [
            [
              'Software Build / Profile',
              `v${(params.softwareVersion || '').replace(/^v/i, '')}${
                params.activeProfileId ? ` | Profile: ${params.activeProfileId}` : ''
              }`.trim(),
            ],
          ]
        : []),
      ['Classification / Distribution', params.classification],
      ...(params.softwareClassification?.trim()
        ? [['Software Classification', params.softwareClassification.trim()]]
        : []),
    ];
    this.cursorY = Math.min(y - boxH - 22, 375);
    this.addTable({
      columns: [
        { header: 'Document Control Field', width: 165, align: 'left' },
        { header: 'Recorded Trial Specification', width: CONTENT_WIDTH_PT - 165, align: 'left' },
      ],
      rows: coverRows,
      fontSize: 8.6,
      headerFontSize: 8.5,
      rowPaddingY: 3.6,
    });

    if (params.distributionStatement && params.distributionStatement.trim().length > 0) {
      const distLines = this.wrapText(
        `DISTRIBUTION STATEMENT: ${params.distributionStatement.trim()}`,
        this.fontRegular,
        8.3,
        CONTENT_WIDTH_PT - 16
      );
      const distH = Math.max(20, distLines.length * 11 + 10);
      const boxTop = Math.min(this.cursorY, 130);
      if (boxTop - distH > 62) {
        page.drawRectangle({
          x: MARGIN_X_PT,
          y: boxTop - distH,
          width: CONTENT_WIDTH_PT,
          height: distH,
          color: WORD_COLORS.zebraTint,
          borderColor: WORD_COLORS.borderLight,
          borderWidth: 0.5,
        });
        let dy = boxTop - 13;
        for (const dl of distLines) {
          this.drawSafeText(page, dl, {
            x: MARGIN_X_PT + 8,
            y: dy,
            size: 8.3,
            font: this.fontRegular,
            color: WORD_COLORS.textDark,
          });
          dy -= 11;
        }
      }
    }

    // Bottom classification marking on cover
    const clsBottomW = this.fontBold.widthOfTextAtSize(cls, 9.5);
    this.drawSafeText(page, cls, {
      x: MARGIN_X_PT + (CONTENT_WIDTH_PT - clsBottomW) / 2,
      y: 44,
      size: 9.5,
      font: this.fontBold,
      color: WORD_COLORS.black,
    });

    // Always begin Section 1.0 cleanly on Page 2
    this.addPage();
  }

  /**
   * Section Heading (e.g., "1.0 Executive Summary & Certification Verdict")
   * 13 pt Bold #000000, underlined with 0.75 pt #333333 rule, 16 pt top spacing, orphan-protected.
   */
  public addSectionHeading(sectionNumber: string, title: string): void {
    // Keep heading + at least 3 lines of following body text together
    this.ensureSpace(78);
    if (this.cursorY < A4_HEIGHT_PT - MARGIN_TOP_PT - 4) {
      this.cursorY -= 16;
    }

    const heading = `${sectionNumber}  ${title}`;
    this.drawSafeText(this.currentPage, heading, {
      x: MARGIN_X_PT,
      y: this.cursorY,
      size: 13,
      font: this.fontBold,
      color: WORD_COLORS.black,
    });

    this.cursorY -= 5;
    this.currentPage.drawLine({
      start: { x: MARGIN_X_PT, y: this.cursorY },
      end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y: this.cursorY },
      thickness: 0.75,
      color: WORD_COLORS.ruleDark,
    });
    this.cursorY -= 14;
  }

  /**
   * Subheading (e.g., "3.1 Calibration Geometry")
   * 11 pt Bold #111111, 10 pt top spacing, orphan-protected.
   */
  public addSubheading(subNumber: string, title: string): void {
    this.ensureSpace(54);
    if (this.cursorY < A4_HEIGHT_PT - MARGIN_TOP_PT - 4) {
      this.cursorY -= 10;
    }
    const label = `${subNumber}  ${title}`;
    this.drawSafeText(this.currentPage, label, {
      x: MARGIN_X_PT,
      y: this.cursorY,
      size: 11,
      font: this.fontBold,
      color: WORD_COLORS.textDark,
    });
    this.cursorY -= 16;
  }

  /**
   * Body Paragraph: 10 pt Regular #111111, 14.5 pt line height, 6 pt trailing spacing.
   */
  public addParagraph(
    text: string,
    opts?: {
      font?: PDFFont;
      size?: number;
      lineHeight?: number;
      color?: RGB;
      indentPt?: number;
      spaceAfter?: number;
    }
  ): void {
    const font = opts?.font ?? this.fontRegular;
    const size = opts?.size ?? 10;
    const lineHeight = opts?.lineHeight ?? 14.5;
    const indent = opts?.indentPt ?? 0;
    const spaceAfter = opts?.spaceAfter ?? 6;
    const color = opts?.color ?? WORD_COLORS.textDark;

    const lines = this.wrapText(text, font, size, CONTENT_WIDTH_PT - indent);
    if (lines.length === 0) return;

    for (let i = 0; i < lines.length; i++) {
      this.ensureSpace(lineHeight + 2);
      this.drawSafeText(this.currentPage, lines[i], {
        x: MARGIN_X_PT + indent,
        y: this.cursorY,
        size,
        font,
        color,
      });
      this.cursorY -= lineHeight;
    }
    this.cursorY -= spaceAfter;
  }

  /**
   * Clean bullet list with hanging indent.
   */
  public addBulletList(items: string[]): void {
    for (const item of items) {
      const lines = this.wrapText(item, this.fontRegular, 9.8, CONTENT_WIDTH_PT - 18);
      if (lines.length === 0) continue;
      this.ensureSpace(Math.min(lines.length, 2) * 14 + 4);
      for (let i = 0; i < lines.length; i++) {
        this.ensureSpace(14.5);
        if (i === 0) {
          this.drawSafeText(this.currentPage, '-', {
            x: MARGIN_X_PT + 6,
            y: this.cursorY,
            size: 10,
            font: this.fontBold,
            color: WORD_COLORS.black,
          });
        }
        this.drawSafeText(this.currentPage, lines[i], {
          x: MARGIN_X_PT + 16,
          y: this.cursorY,
          size: 9.8,
          font: this.fontRegular,
          color: WORD_COLORS.textDark,
        });
        this.cursorY -= 14;
      }
      this.cursorY -= 2.5;
    }
    this.cursorY -= 4;
  }

  /**
   * Formal Academic / Defense Callout Summary Box (pure white / ultra-light tint, thin dark border).
   */
  public addSummaryNoticeBox(title: string, bodyText: string): void {
    const bodyLines = this.wrapText(bodyText, this.fontRegular, 9.5, CONTENT_WIDTH_PT - 20);
    const boxH = 26 + bodyLines.length * 13.5;
    this.ensureSpace(boxH + 10);

    const topY = this.cursorY;
    const bottomY = topY - boxH;
    this.currentPage.drawRectangle({
      x: MARGIN_X_PT,
      y: bottomY,
      width: CONTENT_WIDTH_PT,
      height: boxH,
      color: WORD_COLORS.zebraTint,
      borderColor: WORD_COLORS.ruleDark,
      borderWidth: 0.75,
    });

    this.drawSafeText(this.currentPage, title, {
      x: MARGIN_X_PT + 10,
      y: topY - 14,
      size: 9.5,
      font: this.fontBold,
      color: WORD_COLORS.black,
    });

    let y = topY - 28;
    for (const line of bodyLines) {
      this.drawSafeText(this.currentPage, line, {
        x: MARGIN_X_PT + 10,
        y,
        size: 9.5,
        font: this.fontRegular,
        color: WORD_COLORS.textDark,
      });
      y -= 13.5;
    }

    this.cursorY = bottomY - 10;
  }

  private fitSingleLine(
    rawText: string,
    font: PDFFont,
    size: number,
    maxWidthPt: number
  ): string {
    const clean = sanitizeWinAnsiAscii(rawText);
    if (font.widthOfTextAtSize(clean, size) <= maxWidthPt) return clean;
    const ellipsis = '...';
    const ellW = font.widthOfTextAtSize(ellipsis, size);
    let out = '';
    for (const ch of clean) {
      if (font.widthOfTextAtSize(out + ch, size) + ellW <= maxWidthPt) {
        out += ch;
      } else {
        break;
      }
    }
    return out + ellipsis;
  }

  /**
   * Classic Official Word Academic / Defense Table with Automatic Header-Row Repetition
   * across multi-page splits.
   */
  public addTable(config: WordTableConfig): void {
    const fontSize = config.fontSize ?? 8.5;
    const headerFontSize = config.headerFontSize ?? 8.5;
    const padY = config.rowPaddingY ?? 4;
    const padX = fontSize <= 7.8 ? 2.5 : 4.5;
    const lineH = fontSize + 2.8;

    // Normalize column widths to fit CONTENT_WIDTH_PT cleanly
    const rawTotalW = config.columns.reduce((s, c) => s + c.width, 0) || CONTENT_WIDTH_PT;
    const scale = CONTENT_WIDTH_PT / rawTotalW;
    const cols = config.columns.map((c) => ({
      ...c,
      width: c.width * scale,
    }));

    // Optional Table Caption above table (kept with header + first row)
    const headerWrapped = cols.map((col) =>
      this.wrapText(col.header, this.fontBold, headerFontSize, col.width - padX * 2)
    );
    const headerLinesCount = Math.max(1, ...headerWrapped.map((l) => l.length));
    const headerH = headerLinesCount * (headerFontSize + 2.5) + padY * 2;

    const firstRowMinH = lineH + padY * 2;
    this.ensureSpace((config.caption ? 16 : 0) + headerH + firstRowMinH + 6);

    if (config.caption) {
      const capLines = this.wrapText(config.caption, this.fontItalic, 9, CONTENT_WIDTH_PT);
      for (const cl of capLines) {
        this.drawSafeText(this.currentPage, cl, {
          x: MARGIN_X_PT,
          y: this.cursorY,
          size: 9,
          font: this.fontItalic,
          color: WORD_COLORS.textDark,
        });
        this.cursorY -= 12;
      }
      this.cursorY -= 2;
    }

    const drawHeaderRow = () => {
      const topY = this.cursorY;
      const botY = topY - headerH;

      // Light neutral header fill (#F2F2F2)
      this.currentPage.drawRectangle({
        x: MARGIN_X_PT,
        y: botY,
        width: CONTENT_WIDTH_PT,
        height: headerH,
        color: WORD_COLORS.headerTint,
      });

      // 1.0 pt solid black top rule & 0.75 pt bottom header rule
      this.currentPage.drawLine({
        start: { x: MARGIN_X_PT, y: topY },
        end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y: topY },
        thickness: 1.0,
        color: WORD_COLORS.black,
      });
      this.currentPage.drawLine({
        start: { x: MARGIN_X_PT, y: botY },
        end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y: botY },
        thickness: 0.75,
        color: WORD_COLORS.black,
      });

      let cx = MARGIN_X_PT;
      for (let c = 0; c < cols.length; c++) {
        const col = cols[c];
        const lines = headerWrapped[c];
        let ly = topY - padY - headerFontSize;
        for (const line of lines) {
          const textW = this.fontBold.widthOfTextAtSize(line, headerFontSize);
          let tx = cx + padX;
          if (col.align === 'right') {
            tx = cx + col.width - padX - textW;
          } else if (col.align === 'center') {
            tx = cx + (col.width - textW) / 2;
          }
          this.drawSafeText(this.currentPage, line, {
            x: tx,
            y: ly,
            size: headerFontSize,
            font: this.fontBold,
            color: WORD_COLORS.black,
          });
          ly -= headerFontSize + 2.5;
        }
        // Subtle vertical column separator
        if (c > 0) {
          this.currentPage.drawLine({
            start: { x: cx, y: topY },
            end: { x: cx, y: botY },
            thickness: 0.5,
            color: WORD_COLORS.borderLight,
          });
        }
        cx += col.width;
      }

      this.cursorY = botY;
    };

    const drawBottomRule = () => {
      this.currentPage.drawLine({
        start: { x: MARGIN_X_PT, y: this.cursorY },
        end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y: this.cursorY },
        thickness: 1.0,
        color: WORD_COLORS.black,
      });
    };

    drawHeaderRow();

    for (let r = 0; r < config.rows.length; r++) {
      const row = config.rows[r];
      const cellWrapped = cols.map((col, cIdx) => {
        const font = col.mono ? this.fontMono : this.fontRegular;
        const val = row[cIdx] ?? '';
        return this.wrapText(val, font, fontSize, col.width - padX * 2);
      });
      const maxLines = Math.max(1, ...cellWrapped.map((l) => l.length));
      const rowH = maxLines * lineH + padY * 2;

      // Page break inside multi-page table: close current table bottom rule, new page, repeat header!
      if (this.cursorY - rowH < MARGIN_BOTTOM_PT) {
        drawBottomRule();
        this.addPage();
        drawHeaderRow();
      }

      const topY = this.cursorY;
      const botY = topY - rowH;

      // Ultra-subtle zebra tint on odd rows
      if (r % 2 === 1) {
        this.currentPage.drawRectangle({
          x: MARGIN_X_PT,
          y: botY,
          width: CONTENT_WIDTH_PT,
          height: rowH,
          color: WORD_COLORS.zebraTint,
        });
      }

      // Bottom interior row border
      this.currentPage.drawLine({
        start: { x: MARGIN_X_PT, y: botY },
        end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y: botY },
        thickness: 0.5,
        color: WORD_COLORS.borderLight,
      });

      let cx = MARGIN_X_PT;
      for (let c = 0; c < cols.length; c++) {
        const col = cols[c];
        const font = col.mono ? this.fontMono : this.fontRegular;
        const lines = cellWrapped[c];
        let ly = topY - padY - fontSize;
        for (const line of lines) {
          const textW = font.widthOfTextAtSize(line, fontSize);
          let tx = cx + padX;
          if (col.align === 'right') {
            tx = cx + col.width - padX - textW;
          } else if (col.align === 'center') {
            tx = cx + (col.width - textW) / 2;
          }
          this.drawSafeText(this.currentPage, line, {
            x: tx,
            y: ly,
            size: fontSize,
            font,
            color: WORD_COLORS.textDark,
          });
          ly -= lineH;
        }
        if (c > 0) {
          this.currentPage.drawLine({
            start: { x: cx, y: topY },
            end: { x: cx, y: botY },
            thickness: 0.5,
            color: WORD_COLORS.borderLight,
          });
        }
        cx += col.width;
      }

      this.cursorY = botY;
    }

    drawBottomRule();
    this.cursorY -= 12;
  }

  /**
   * Embeds a PNG/JPG data URL safely without throwing on malformed images.
   */
  private async embedImageSafe(dataUrl: string): Promise<PDFImage | null> {
    const decoded = decodeImageDataUrl(dataUrl);
    if (!decoded || decoded.bytes.byteLength < 16) return null;
    try {
      if (decoded.format === 'png') {
        return await this.pdfDoc.embedPng(decoded.bytes);
      }
      return await this.pdfDoc.embedJpg(decoded.bytes);
    } catch {
      // Fallback attempt in case mime header mismatched bytes
      try {
        return decoded.format === 'png'
          ? await this.pdfDoc.embedJpg(decoded.bytes)
          : await this.pdfDoc.embedPng(decoded.bytes);
      } catch {
        return null;
      }
    }
  }

  /**
   * Draws an atomic figure block (Full Width 1-up, Side-by-Side 2-up, or 2x2 Contact Sheet).
   * Preserves exact aspect ratio inside each frame box and guarantees captions never orphan.
   */
  public async addFigureRow(
    figures: WordFigureInput[],
    columns: 1 | 2,
    maxImageHeightPt: number
  ): Promise<void> {
    if (figures.length === 0) return;

    const gapX = columns === 2 ? 14 : 0;
    const cellW = (CONTENT_WIDTH_PT - gapX * (columns - 1)) / columns;

    // Pre-embed images & measure captions so the entire row is placed atomically
    const prepared = await Promise.all(
      figures.map(async (fig) => {
        const img = await this.embedImageSafe(fig.dataUrl);
        const boxW = Math.max(24, cellW - 8);
        const boxH = Math.max(24, maxImageHeightPt);
        let drawW = boxW;
        let drawH = Math.min(boxH, boxW * 0.62);
        if (img && img.width > 0 && img.height > 0) {
          const scale = Math.min(boxW / img.width, boxH / img.height);
          drawW = img.width * scale;
          drawH = img.height * scale;
        }
        const captionFull = fig.caption
          ? `${fig.figureNumber}: ${fig.title} - ${fig.caption}`
          : `${fig.figureNumber}: ${fig.title}`;
        const capLines = this.wrapText(captionFull, this.fontItalic, 8.8, cellW);
        const metaLines = fig.metaLine
          ? this.wrapText(fig.metaLine, this.fontMono, 7.5, cellW)
          : [];
        return {
          fig,
          img,
          drawW,
          drawH,
          capLines,
          metaLines,
        };
      })
    );

    const frameH = Math.max(...prepared.map((p) => p.drawH)) + 8;
    const cellHeights = prepared.map(
      (p) => frameH + 6 + Math.max(1, p.capLines.length) * 11.5 + p.metaLines.length * 10
    );
    const rowHeight = Math.max(...cellHeights);
    const rowGap = 12;

    this.ensureSpace(rowHeight + rowGap);

    const rowTopY = this.cursorY;
    const frameBottomY = rowTopY - frameH;

    for (let i = 0; i < prepared.length; i++) {
      const p = prepared[i];
      const cellX = MARGIN_X_PT + i * (cellW + gapX);

      // Thin 0.5 pt framing border around pure white figure box
      this.currentPage.drawRectangle({
        x: cellX,
        y: frameBottomY,
        width: cellW,
        height: frameH,
        color: WORD_COLORS.white,
        borderColor: WORD_COLORS.borderLight,
        borderWidth: 0.5,
      });

      if (p.img) {
        const imgX = cellX + (cellW - p.drawW) / 2;
        const imgY = frameBottomY + (frameH - p.drawH) / 2;
        this.currentPage.drawImage(p.img, {
          x: imgX,
          y: imgY,
          width: p.drawW,
          height: p.drawH,
        });
      } else {
        const msg = 'Image asset unavailable';
        const mw = this.fontItalic.widthOfTextAtSize(msg, 8.5);
        this.drawSafeText(this.currentPage, msg, {
          x: cellX + (cellW - mw) / 2,
          y: frameBottomY + frameH / 2 - 4,
          size: 8.5,
          font: this.fontItalic,
          color: WORD_COLORS.chromeGray,
        });
      }

      // Figure Caption directly beneath frame (atomic — cannot orphan)
      let cy = frameBottomY - 11;
      for (let li = 0; li < p.capLines.length; li++) {
        const line = p.capLines[li];
        // Bold figure prefix on line 0
        if (li === 0 && line.startsWith(`${p.fig.figureNumber}:`)) {
          const prefix = `${p.fig.figureNumber}:`;
          const rest = line.slice(prefix.length);
          this.drawSafeText(this.currentPage, prefix, {
            x: cellX,
            y: cy,
            size: 8.8,
            font: this.fontBold,
            color: WORD_COLORS.black,
          });
          const prefixW = this.fontBold.widthOfTextAtSize(prefix, 8.8);
          this.drawSafeText(this.currentPage, rest, {
            x: cellX + prefixW,
            y: cy,
            size: 8.8,
            font: this.fontItalic,
            color: WORD_COLORS.textDark,
          });
        } else {
          this.drawSafeText(this.currentPage, line, {
            x: cellX,
            y: cy,
            size: 8.8,
            font: this.fontItalic,
            color: WORD_COLORS.textDark,
          });
        }
        cy -= 11.5;
      }

      for (const ml of p.metaLines) {
        this.drawSafeText(this.currentPage, ml, {
          x: cellX,
          y: cy,
          size: 7.5,
          font: this.fontMono,
          color: WORD_COLORS.chromeGray,
        });
        cy -= 10;
      }
    }

    this.cursorY = rowTopY - rowHeight - rowGap;
  }

  /**
   * Formal Word-Style Approval & Sign-Off Block (Section 7.0).
   */
  public addSignOffBlock(params: {
    author: string;
    reviewer: string;
    facility: string;
    dateStr: string;
    customRoles?: Array<{ role: string; name: string; date?: string }>;
  }): void {
    const customRows =
      params.customRoles && params.customRoles.length > 0
        ? params.customRoles
            .filter((r) => (r.role && r.role.trim()) || (r.name && r.name.trim()))
            .map((r) => [
              r.role?.trim() || 'Signatory Authority',
              r.name?.trim() || '',
              '',
              r.date !== undefined ? r.date : '',
            ])
        : [];

    const rows =
      customRows.length > 0
        ? customRows
        : [
            ['Prepared By (Analyst)', params.author || 'Optical Metrology Engineer', '', params.dateStr],
            ['Reviewed By (Metrology / QA)', params.reviewer || 'Quality Assurance Authority', '', ''],
            ['Facility / Issuing Authority', params.facility || 'Optical Test Range', '', ''],
          ];

    this.addTable({
      columns: [
        { header: 'Role / Authority', width: 130, align: 'left' },
        { header: 'Name / Title', width: 135, align: 'left' },
        { header: 'Signature', width: 116, align: 'left' },
        { header: 'Date', width: 70, align: 'center', mono: true },
      ],
      rows,
      fontSize: 8.8,
      headerFontSize: 8.5,
      rowPaddingY: 8,
    });
  }

  /**
   * Two-pass running header (Pages 2+) and running footer ("Page X of Y") across all pages,
   * then serializes the PDF to Uint8Array.
   */
  public async finalize(chrome: WordChromeConfig): Promise<{
    pdfBytes: Uint8Array;
    pageCount: number;
  }> {
    const totalPages = this.pages.length;
    const cleanTitle = sanitizeWinAnsiAscii(chrome.documentTitle || 'Optical Trajectory Analysis Report');
    this.pdfDoc.setTitle(cleanTitle);
    this.pdfDoc.setSubject(
      sanitizeWinAnsiAscii(
        chrome.softwareClassification || 'Optical Trajectory Analysis Report'
      )
    );
    this.pdfDoc.setCreator('Optical Trajectory Analysis Report');
    this.pdfDoc.setProducer('Optical Trajectory Analysis Report');

    const headerLeft = sanitizeWinAnsiAscii(
      `${chrome.documentTitle}${chrome.testId ? ` | ${chrome.testId}` : ''}`
    );
    const headerRight = sanitizeWinAnsiAscii(
      `${chrome.classification}${chrome.revision ? ` | ${chrome.revision}` : ''}`
    );
    const footerLeft = formatWordFooterLeft(chrome);

    for (let i = 0; i < totalPages; i++) {
      const page = this.pages[i];
      const pageNum = i + 1;

      // Running Header on Pages 2+ (and optionally Page 1 if not skipped)
      const showHeader = pageNum > 1 || (!chrome.skipFirstPageHeader && !this.hasDedicatedCover);
      if (showHeader && pageNum > 1) {
        const headerY = A4_HEIGHT_PT - 40;
        const leftFitted = this.fitSingleLine(headerLeft, this.fontRegular, 8.2, CONTENT_WIDTH_PT * 0.62);
        const rightFitted = this.fitSingleLine(headerRight, this.fontRegular, 8.2, CONTENT_WIDTH_PT * 0.36);
        const rightW = this.fontRegular.widthOfTextAtSize(rightFitted, 8.2);

        this.drawSafeText(page, leftFitted, {
          x: MARGIN_X_PT,
          y: headerY,
          size: 8.2,
          font: this.fontRegular,
          color: WORD_COLORS.chromeGray,
        });
        this.drawSafeText(page, rightFitted, {
          x: MARGIN_X_PT + CONTENT_WIDTH_PT - rightW,
          y: headerY,
          size: 8.2,
          font: this.fontRegular,
          color: WORD_COLORS.chromeGray,
        });
        page.drawLine({
          start: { x: MARGIN_X_PT, y: headerY - 5 },
          end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y: headerY - 5 },
          thickness: 0.5,
          color: WORD_COLORS.hairline,
        });
      }

      // Running Footer on all pages except dedicated cover page
      const skipFooter = pageNum === 1 && (this.hasDedicatedCover || chrome.skipFirstPageFooter);
      if (!skipFooter) {
        const footerY = 34;
        page.drawLine({
          start: { x: MARGIN_X_PT, y: footerY + 12 },
          end: { x: MARGIN_X_PT + CONTENT_WIDTH_PT, y: footerY + 12 },
          thickness: 0.5,
          color: WORD_COLORS.hairline,
        });

        const pageStr = `Page ${pageNum} of ${totalPages}`;
        const pageStrW = this.fontBold.widthOfTextAtSize(pageStr, 8.2);
        // Guarantee strict non-overlapping clearance (>= 14 pt) between left IST+version footer and right Page X of Y
        const maxLeftFooterW = Math.max(120, CONTENT_WIDTH_PT - pageStrW - 14);
        const leftFitted = this.fitSingleLine(footerLeft, this.fontRegular, 7.6, maxLeftFooterW);

        this.drawSafeText(page, leftFitted, {
          x: MARGIN_X_PT,
          y: footerY,
          size: 7.6,
          font: this.fontRegular,
          color: WORD_COLORS.chromeGray,
        });
        this.drawSafeText(page, pageStr, {
          x: MARGIN_X_PT + CONTENT_WIDTH_PT - pageStrW,
          y: footerY,
          size: 8.2,
          font: this.fontBold,
          color: WORD_COLORS.chromeGray,
        });
        if (chrome.softwareClassification && chrome.softwareClassification.trim().length > 0) {
          const swFitted = this.fitSingleLine(
            chrome.softwareClassification.trim(),
            this.fontItalic,
            6.8,
            CONTENT_WIDTH_PT
          );
          this.drawSafeText(page, swFitted, {
            x: MARGIN_X_PT,
            y: footerY - 10,
            size: 6.8,
            font: this.fontItalic,
            color: WORD_COLORS.chromeGray,
          });
        }
      }
    }

    const pdfBytes = await this.pdfDoc.save();
    return { pdfBytes, pageCount: totalPages };
  }
}
