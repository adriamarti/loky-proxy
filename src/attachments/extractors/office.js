import ExcelJS from 'exceljs';
import mammoth from 'mammoth';
import { AttachmentError, isValidUtf8TextBuffer } from '../inspect.js';

function formatExcelCellValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) {
      return value.richText.map((part) => part?.text || '').join('');
    }
    if (value.result !== undefined && value.result !== null) {
      return formatExcelCellValue(value.result);
    }
    if (typeof value.text === 'string') {
      return value.text;
    }
    if (typeof value.hyperlink === 'string') {
      return value.hyperlink;
    }
    if (typeof value.formula === 'string') {
      return value.formula;
    }
  }
  return String(value);
}

export async function extractDocx(buffer) {
  try {
    const result = await mammoth.extractRawText({ buffer });
    return typeof result?.value === 'string' ? result.value : '';
  } catch (err) {
    throw new AttachmentError(422, 'malformed_attachment', `Failed to extract DOCX content: ${err.message}`);
  }
}

export async function extractXlsx(buffer) {
  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);

    const sections = [];
    for (const worksheet of workbook.worksheets) {
      const lines = [];
      worksheet.eachRow({ includeEmpty: false }, (row) => {
        const values = [];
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
    throw new AttachmentError(422, 'malformed_attachment', `Failed to extract XLSX content: ${err.message}`);
  }
}

export function extractPlainText(buffer) {
  if (!isValidUtf8TextBuffer(buffer)) {
    throw new AttachmentError(422, 'malformed_attachment', 'Text attachment is not valid UTF-8');
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
}
