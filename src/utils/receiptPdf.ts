/**
 * Minimal single-page PDF builder (Helvetica). No external PDF dependency.
 * Suitable for payment receipts with a fixed set of text lines.
 */

export type ReceiptPdfLine = {
  text: string;
  size?: number;
  bold?: boolean;
  gapAfter?: number;
};

function escapePdfText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, (ch) => {
      // Drop non-latin1-ish chars for core PDF fonts; keep a safe placeholder.
      const code = ch.charCodeAt(0);
      if (code <= 0xff) return ch;
      return '?';
    });
}

function encodePdfString(str: string): string {
  return `(${escapePdfText(str)})`;
}

/** Build a simple text-only PDF from top-to-bottom lines. */
export function buildReceiptPdf(lines: ReceiptPdfLine[], title = 'Payment Receipt'): Buffer {
  const pageWidth = 595; // A4
  const pageHeight = 842;
  const marginX = 50;
  let y = pageHeight - 56;

  const content: string[] = [];
  content.push('BT');

  // Title
  content.push('/F2 18 Tf');
  content.push(`1 0 0 1 ${marginX} ${y} Tm`);
  content.push(`${encodePdfString(title)} Tj`);
  y -= 28;

  for (const line of lines) {
    const size = line.size ?? 11;
    const font = line.bold ? '/F2' : '/F1';
    const gap = line.gapAfter ?? Math.round(size * 1.45);
    if (y < 60) break;
    content.push(`${font} ${size} Tf`);
    content.push(`1 0 0 1 ${marginX} ${y} Tm`);
    content.push(`${encodePdfString(line.text || ' ')} Tj`);
    y -= gap;
  }

  content.push('ET');
  const stream = content.join('\n');
  const streamBytes = Buffer.from(stream, 'utf8');

  const objects: string[] = [];
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  objects.push(
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>\nendobj\n`,
  );
  objects.push(
    `4 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
  );
  objects.push('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  objects.push('6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n');

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
  pdf += `startxref\n${xrefStart}\n%%EOF`;

  return Buffer.from(pdf, 'utf8');
}

export function formatInrFromPaise(paise: number): string {
  const rupees = (Number(paise) || 0) / 100;
  return `INR ${rupees.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatReceiptDate(value?: Date | string | null): string {
  if (!value) return '—';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
