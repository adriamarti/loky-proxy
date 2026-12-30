import ExcelJS from 'exceljs';
import mammoth from 'mammoth';
import { AttachmentError, isValidUtf8TextBuffer } from '../inspect.ts';

function formatExcelCellValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.richText)) {
      return obj.richText.map((part) => (part as { text?: string })?.text || '').join('');
    }
    if (obj.result !== undefined && obj.result !== null) {
      return formatExcelCellValue(obj.result);
    }
    if (typeof obj.text === 'string') {
      return obj.text;
    }
    if (typeof obj.hyperlink === 'string') {
      return obj.hyperlink;
    }
    if (typeof obj.formula === 'string') {
      return obj.formula;
    }
  }
  return String(value);
}

export async function extractDocx(buffer: Buffer): Promise<string> {
  try {
    const result = await mammoth.extractRawText({ buffer });
    return typeof result?.value === 'string' ? result.value : '';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new AttachmentError(422, 'malformed_attachment', `Failed to extract DOCX content: ${message}`);
  }
}

export async function extractXlsx(buffer: Buffer): Promise<string> {
  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);

    const sections: string[] = [];
    for (const worksheet of workbook.worksheets) {
      const lines: string[] = [];
      worksheet.eachRow({ includeEmpty: false }, (row) => {
        const values: string[] = [];
        for (let col = 1; col <= row.cellCount; col += 1) {
          values.push(formatExcelCellValue(row.getCell(col).value).trim());
        }
        const joined = values.join(' | ').trim();
        if (joined && joined.replace(/\|/g, '').trim().length > 0) {
          lines.push(joined);
        }
      });

      if (lines.length > 0) {
        sections.push(`[Hoja: ${worksheet.name}]\n${lines.join('\n')}`);
      }
    }

    return sections.join('\n\n');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new AttachmentError(422, 'malformed_attachment', `Failed to extract XLSX content: ${message}`);
  }
}

export function extractPlainText(buffer: Buffer): string {
  if (!isValidUtf8TextBuffer(buffer)) {
    throw new AttachmentError(422, 'malformed_attachment', 'Text attachment is not valid UTF-8');
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
}
