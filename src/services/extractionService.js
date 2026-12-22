import fs from 'fs';
import zlib from 'zlib';
import pdfParse from 'pdf-parse';

// Helper: Normalize Cyrillic homoglyphs & special unicode quotes/dashes
export const normalizeText = (str) => {
  if (!str) return '';
  return str
    .replace(/\u0437/g, 's') // Cyrillic small letter ze (з) -> s
    .replace(/\u0417/g, 'S') // Cyrillic capital letter ze (З) -> S
    .replace(/\u043E/g, 'o') // Cyrillic small letter o (о) -> o
    .replace(/\u041E/g, 'O') // Cyrillic capital letter o (О) -> O
    .replace(/\u0441/g, 'c') // Cyrillic small letter es (с) -> c
    .replace(/\u0421/g, 'C') // Cyrillic capital letter es (С) -> C
    .replace(/\u0430/g, 'a') // Cyrillic small letter a (а) -> a
    .replace(/\u0410/g, 'A') // Cyrillic capital letter a (А) -> A
    .replace(/\u0435/g, 'e') // Cyrillic small letter ie (е) -> e
    .replace(/\u0415/g, 'E') // Cyrillic capital letter ie (Е) -> E
    .replace(/\u0440/g, 'p') // Cyrillic small letter er (р) -> p
    .replace(/\u0420/g, 'P') // Cyrillic capital letter er (Р) -> P
    .replace(/\u0456/g, 'i') // Cyrillic small letter byelorussian-ukrainian i (і) -> i
    .replace(/\u0406/g, 'I') // Cyrillic capital letter byelorussian-ukrainian i (І) -> I
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015]/g, '-') // en-dash, em-dash -> hyphen
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"');
};

// Helper: Parse any date format to standard ISO YYYY-MM-DD for HTML input[type="date"]
export const parseToIsoDate = (dateStr) => {
  if (!dateStr) return '';
  const raw = String(dateStr).trim();
  if (!raw || raw.length < 6) return '';

  const monthNames = {
    jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
    jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
  };

  const formatValid = (yearNum, monthNum, dayNum) => {
    const y = Number(yearNum);
    const m = Number(monthNum);
    const d = Number(dayNum);
    if (!y || y < 1990 || y > 2050 || m < 1 || m > 12 || d < 1 || d > 31) return '';
    return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  };

  // Format: 21-Aug-2026 or 21/Aug/2026 or 21-August-2026 (anywhere near start/inside string)
  const dayMonYear = raw.match(/(\d{1,2})(?:st|nd|rd|th)?[-/\s,]+([A-Za-z]{3,9})[-/\s,]+(\d{2,4})/i);
  if (dayMonYear) {
    const mon = monthNames[dayMonYear[2].toLowerCase().substring(0, 3)];
    if (mon) {
      const y = dayMonYear[3].length === 2 ? `20${dayMonYear[3]}` : dayMonYear[3];
      const valid = formatValid(y, mon, dayMonYear[1]);
      if (valid) return valid;
    }
  }

  // Format: August 21, 2026 or Nov 21 2026
  const monDayYear = raw.match(/\b([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{2,4})\b/i);
  if (monDayYear) {
    const mon = monthNames[monDayYear[1].toLowerCase().substring(0, 3)];
    if (mon) {
      const y = monDayYear[3].length === 2 ? `20${monDayYear[3]}` : monDayYear[3];
      const valid = formatValid(y, mon, monDayYear[2]);
      if (valid) return valid;
    }
  }

  // Format: YYYY-MM-DD or YYYY/MM/DD
  const ymd = raw.match(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (ymd) {
    const valid = formatValid(ymd[1], ymd[2], ymd[3]);
    if (valid) return valid;
  }

  // Format: DD-MM-YYYY or DD/MM/YYYY or DD.MM.YYYY
  const dmy = raw.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/);
  if (dmy) {
    const valid = formatValid(dmy[3], dmy[2], dmy[1]);
    if (valid) return valid;
  }

  return '';
};

const PLACEHOLDER_VALUE_REGEX = /^(?:no\.?|number|n\/?a|na|nil|none|tbd|dash|-+|_+|\.+|page(?:\s*\d+)?|date|status|remark|remarks|comments|designation|signature|sign|initiator|reviewer|approver|checked|admin|system|size|qty|manufactured|details|record|list)$/i;

const STOP_LABEL_REGEX = /^(?:document\s*no|doc\.?\s*no|sop\s*no|pqr\s*no|apqr|title|version|rev(?:ision)?|department|dept|product|batch|lot|effective|review|expiry|prepared|reviewed|approved|checked|page(?:\s*\d|\s+of)|supersedes|area|section|1\.\s*(?:objective|purpose|scope)|report\s*generated|no\.?|number|n\/?a|na|nil|none|date|signature|sign|status|designation|initiator|reviewer|approver|size|qty)$/i;

const isMeaningfulExtractedValue = (val) => {
  if (!val) return false;
  const trimmed = String(val).replace(/\s+/g, ' ').trim();
  if (trimmed.length < 2) return false;
  if (!/[A-Za-z0-9]/.test(trimmed)) return false;
  if (PLACEHOLDER_VALUE_REGEX.test(trimmed)) return false;
  if (STOP_LABEL_REGEX.test(trimmed)) return false;
  return true;
};

const cleanSignerName = (rawName) => {
  if (!rawName) return '';
  let name = String(rawName).split(/\r?\n/)[0].trim();
  // Strip concatenated or spaced role, date, and column tail tokens (e.g. "Pankaj ChaubeyReviewerMar" or "AdminPage")
  name = name
    .replace(/(?:Initiator|Reviewer|Approver|Designation|Signature|Department|Report\s*Generated|Handed\s*Over|To\s*:|From\s*:|Reason\s*:|Status\s*:|Date\s*:).*$/i, '')
    .replace(/\b(?:Sign(?:ed)?|Date|Role|Page(?:\s*\d+)?|Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b.*$/i, '')
    .replace(/Page\d*$/i, '')
    .replace(/[\d/:_-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!isMeaningfulExtractedValue(name)) return '';
  if (/^(?:admin|system|user|unknown|name|by|on|in|at|the|of|for)$/i.test(name)) return '';
  if (name.length < 3 || !/[A-Za-z]{2,}/.test(name)) return '';
  return name;
};

/**
 * Dynamically extracts same-line ("Label: Value") OR next-line ("Label\nValue") table values from PDF text
 */
const extractNextOrSameLineValue = (text, labelPatterns, maxChars = 120) => {
  if (!text) return '';
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  for (const pat of labelPatterns) {
    const inlineRx = new RegExp(`(?:^|\\s)${pat}\\s*(?:No\\.?|Number|#|Name|Date)?\\s*[:\\-\\t]\\s*([^\\r\\n]{2,${maxChars}})`, 'i');
    const inlineMatch = text.match(inlineRx);
    if (inlineMatch && inlineMatch[1]) {
      const val = inlineMatch[1].trim();
      if (isMeaningfulExtractedValue(val)) return val;
    }

    const lineLabelRx = new RegExp(`^${pat}(?:\\s*(?:No\\.?|Number|#|Name|Date))?\\s*:?$`, 'i');
    for (let i = 0; i < lines.length - 1; i++) {
      if (lineLabelRx.test(lines[i])) {
        const nextLine = lines[i + 1];
        if (nextLine && nextLine.length >= 2 && nextLine.length <= maxChars && isMeaningfulExtractedValue(nextLine)) {
          return nextLine;
        }
      }
    }
  }
  return '';
};

const callGeminiStructuredExtract = async ({ fileBuffer, mimeType, extractedText, originalFilename, masterContext = {} }) => {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;

  const models = [
    process.env.GEMINI_MODEL,
    'gemini-2.5-flash',
    'gemini-3.6-flash',
    'gemini-flash-latest'
  ].filter(Boolean);

  const deptList = (masterContext.departments || []).map((d) => d.name).join(', ');
  const typeList = (masterContext.documentTypes || []).map((t) => t.name).join(', ');

  const prompt = [
    'You are an expert GxP pharmaceutical document metadata extractor.',
    'Extract ONLY these header fields from the provided document content (and/or attached PDF/image).',
    'Return ONLY valid minified JSON with these exact keys (use empty string "" if not present; format dates as YYYY-MM-DD):',
    '{"documentNumber":"","title":"","version":"","effectiveDate":"","reviewDate":"","department":"","product":"","batchNumber":"","preparedBy":"","reviewedBy":"","approvedBy":"","documentType":""}',
    deptList ? `Prefer matching Department to one of: ${deptList}` : '',
    typeList ? `Prefer matching Document Type to one of: ${typeList}` : '',
    'effectiveDate should capture Effective Date, Issue Date, or Manufacturing (Mfg.) Date.',
    'reviewDate should capture Next Review Date, Review Date, or Expiry Date.',
    `Filename: ${originalFilename || 'document.pdf'}`,
    extractedText ? `Extracted text:\n${extractedText.slice(0, 12000)}` : 'No selectable text — inspect attached PDF/image visually.'
  ].filter(Boolean).join('\n');

  const parts = [{ text: prompt }];
  if (fileBuffer && fileBuffer.length > 0 && fileBuffer.length <= 6 * 1024 * 1024) {
    const safeMime = mimeType || 'application/pdf';
    if (safeMime === 'application/pdf' || safeMime.startsWith('image/')) {
      parts.push({ inline_data: { mime_type: safeMime, data: fileBuffer.toString('base64') } });
    }
  }

  for (const model of models) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 14000);
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 700, responseMimeType: 'application/json' }
          }),
          signal: controller.signal
        }
      );
      clearTimeout(timer);
      if (!res.ok) continue;
      const data = await res.json().catch(() => null);
      const rawJsonText = data?.candidates?.[0]?.content?.parts
        ?.filter((p) => !p.thought && p.text)
        .map((p) => p.text)
        .join('')
        .trim();
      if (!rawJsonText) continue;
      const cleaned = rawJsonText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Try next fallback model or gracefully fall back to regex parser
    }
  }
  return null;
};

// Robust PDF Text Extractor handling:
// 1. Standard text streams
// 2. FlateDecode compressed streams via zlib
// 3. Hexadecimal encoded text strings <48616E64...> Tj
// 4. Literal strings (Text) Tj
// 5. Array text operators [(T) 10 (e) ...] TJ
export const extractPdfRawText = (dataBuffer) => {
  const textPieces = [];

  // Stream extraction (uncompressed + zlib decompressed)
  let pos = 0;
  while (pos < dataBuffer.length) {
    const streamStart = dataBuffer.indexOf('stream', pos);
    if (streamStart === -1) break;

    const dictStart = dataBuffer.lastIndexOf('<<', streamStart);
    const dictStr = dictStart !== -1 ? dataBuffer.slice(dictStart, streamStart).toString('latin1') : '';
    const isFlate = dictStr.includes('FlateDecode');

    let contentStart = streamStart + 6;
    if (dataBuffer[contentStart] === 0x0d && dataBuffer[contentStart + 1] === 0x0a) contentStart += 2;
    else if (dataBuffer[contentStart] === 0x0a || dataBuffer[contentStart] === 0x0d) contentStart += 1;

    const streamEnd = dataBuffer.indexOf('endstream', contentStart);
    if (streamEnd === -1) break;

    const streamData = dataBuffer.slice(contentStart, streamEnd);
    let decodedText = '';

    if (isFlate) {
      try {
        const decompressed = zlib.inflateSync(streamData);
        decodedText = decompressed.toString('latin1');
      } catch (err) {
        try {
          const decompressed = zlib.inflateRawSync(streamData);
          decodedText = decompressed.toString('latin1');
        } catch (err2) {
          decodedText = streamData.toString('latin1');
        }
      }
    } else {
      decodedText = streamData.toString('latin1');
    }

    if (decodedText) {
      // Decode hex strings: <48616E646F766572...> Tj
      const hexMatches = decodedText.matchAll(/<([0-9a-fA-F]+)>\s*Tj/g);
      for (const m of hexMatches) {
        const hex = m[1];
        let str = '';
        for (let i = 0; i < hex.length; i += 2) {
          str += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
        }
        textPieces.push(str);
      }

      // Decode parenthesized strings: (Hello World) Tj
      const parenMatches = decodedText.matchAll(/\(([^()]+)\)\s*Tj/g);
      for (const m of parenMatches) {
        textPieces.push(m[1]);
      }

      // Decode TJ array operators: [(Hello) 10 (World)] TJ or [<4865> 10 <6C6C>] TJ
      const tjMatches = decodedText.matchAll(/\[([\s\S]*?)\]\s*TJ/g);
      for (const m of tjMatches) {
        const inner = m[1];
        const innerParen = inner.matchAll(/\(([^()]+)\)/g);
        for (const p of innerParen) {
          textPieces.push(p[1]);
        }
        const innerHex = inner.matchAll(/<([0-9a-fA-F]+)>/g);
        for (const h of innerHex) {
          const hex = h[1];
          let str = '';
          for (let i = 0; i < hex.length; i += 2) {
            str += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
          }
          textPieces.push(str);
        }
      }
    }

    pos = streamEnd + 9;
  }

  // Also extract uncompressed text outside streams if any
  const rawStr = dataBuffer.toString('latin1');
  const topText = rawStr.match(/\(([^()]{3,100})\)\s*Tj/g);
  if (topText) {
    topText.forEach(t => textPieces.push(t.replace(/^\(|\)\s*Tj$/g, '')));
  }

  return textPieces.join('\n');
};

/**
 * Zero-dependency DOCX word/document.xml extractor using Node zlib
 */
const extractDocxText = (buffer) => {
  try {
    let offset = 0;
    const chunks = [];
    while (offset < buffer.length - 30) {
      const sig = buffer.readUInt32LE(offset);
      if (sig === 0x04034b50) {
        const compression = buffer.readUInt16LE(offset + 8);
        const compSize = buffer.readUInt32LE(offset + 18);
        const fnameLen = buffer.readUInt16LE(offset + 26);
        const extraLen = buffer.readUInt16LE(offset + 28);
        const fname = buffer.slice(offset + 30, offset + 30 + fnameLen).toString('utf8');
        const dataStart = offset + 30 + fnameLen + extraLen;
        if (fname === 'word/document.xml' && compSize > 0 && dataStart + compSize <= buffer.length) {
          const compressed = buffer.slice(dataStart, dataStart + compSize);
          let xmlStr = '';
          if (compression === 8) {
            xmlStr = zlib.inflateRawSync(compressed).toString('utf8');
          } else if (compression === 0) {
            xmlStr = compressed.toString('utf8');
          }
          if (xmlStr) {
            const plain = xmlStr
              .replace(/<\/w:p>/g, '\n')
              .replace(/<[^>]+>/g, ' ')
              .replace(/&amp;/g, '&')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/\s+\n/g, '\n')
              .replace(/[ \t]{2,}/g, ' ');
            chunks.push(plain.trim());
          }
        }
        offset = dataStart + Math.max(1, compSize);
      } else {
        offset++;
      }
    }
    return chunks.join('\n');
  } catch {
    return '';
  }
};

/**
 * Split extracted text into per-page chunks for page-level citations & OCR snippets
 */
const buildOcrPages = (fullText, numPages = 1) => {
  const clean = (fullText || '').trim();
  if (!clean) return [];
  const formFeedSplit = clean.split('\f').map((p) => p.trim()).filter(Boolean);
  if (formFeedSplit.length > 1) {
    return formFeedSplit.map((text, idx) => ({ pageNumber: idx + 1, text }));
  }
  const count = Math.max(1, Number(numPages) || 1);
  if (count === 1 || clean.length < 400) {
    return [{ pageNumber: 1, text: clean }];
  }
  const chunkSize = Math.ceil(clean.length / count);
  const pages = [];
  for (let i = 0; i < count; i++) {
    const slice = clean.slice(i * chunkSize, (i + 1) * chunkSize).trim();
    if (slice) pages.push({ pageNumber: i + 1, text: slice });
  }
  return pages;
};

export const extractPdfMetadata = async (filePath, originalFilename = '', masterContext = {}) => {
  try {
    const dataBuffer = fs.readFileSync(filePath);
    if (!dataBuffer || dataBuffer.length === 0) {
      return {
        success: false,
        error: 'Uploaded file is empty (0 bytes).',
        numPages: 1,
        rawValues: {},
        confidenceScores: {},
        extractionSource: 'validation_failed',
        validation: { isValid: false, hasTextLayer: false, isScannedImagePdf: false, fileSizeBytes: 0 }
      };
    }

    const lowerPath = filePath.toLowerCase();
    const isPdf = lowerPath.endsWith('.pdf');
    if (isPdf) {
      const headStr = dataBuffer.subarray(0, 1024).toString('latin1');
      if (!headStr.includes('%PDF-')) {
        return {
          success: false,
          error: 'Invalid PDF file: Missing standard %PDF- binary signature. Please upload a non-corrupted PDF.',
          numPages: 1,
          rawValues: {},
          confidenceScores: {},
          extractionSource: 'validation_failed',
          validation: { isValid: false, hasTextLayer: false, isScannedImagePdf: false, fileSizeBytes: dataBuffer.length }
        };
      }
    }

    let rawText = '';
    let numPages = 1;
    let pdfInfo = {};
    let extractionSource = 'pdf-stream-zlib-decompressor';

    if (lowerPath.endsWith('.docx')) {
      rawText = extractDocxText(dataBuffer);
      extractionSource = 'docx-xml-extractor';
    } else if (/\.(png|jpe?g|tiff?)$/i.test(lowerPath)) {
      // Image / scan OCR fallback: parse embedded metadata/EXIF comments or filename hints
      rawText = dataBuffer.toString('latin1').replace(/[^\x20-\x7E\n]/g, ' ').replace(/\s{3,}/g, ' ').slice(0, 2000);
      extractionSource = 'scan-ocr-fallback';
    } else {
      // PDF extraction: pdfParse + zlib stream decompression
      try {
        const pdfData = await pdfParse(dataBuffer);
        if (pdfData) {
          numPages = pdfData.numpages || 1;
          pdfInfo = pdfData.info || {};
          if (pdfData.text && pdfData.text.trim().length > 10) {
            rawText = pdfData.text;
          }
        }
      } catch (pdfErr) {
        // Fallback below
      }

      // Only run raw stream extraction when pdf-parse yielded insufficient selectable text
      if (!rawText || rawText.trim().length < 30) {
        const streamExtractedText = extractPdfRawText(dataBuffer);
        if (streamExtractedText && streamExtractedText.trim().length > rawText.trim().length) {
          rawText = streamExtractedText;
        }
      } else {
        extractionSource = 'pdf-parse';
      }
    }

    const text = normalizeText(rawText);
    const hasTextLayer = text.trim().length >= 25;
    const isScannedImagePdf = isPdf && !hasTextLayer;
    const ocrPages = buildOcrPages(text, numPages);
    // Focus primary header/sign-off detection on the first 3 pages so later report sections don't override cover metadata
    const headerText = ocrPages.length > 0 ? ocrPages.slice(0, 3).map((p) => p.text).join('\n') : text.slice(0, 9000);
    const headerLow = headerText.toLowerCase();

    const extracted = {};
    const confidence = {};

    const isValidDocNoToken = (candidate) => {
      if (!candidate) return false;
      const c = String(candidate).trim();
      if (c.length < 3 || c.length > 40) return false;
      if (!/(?:[A-Za-z].*\d|\d.*[A-Za-z]|[/._-]\d)/.test(c)) return false;
      if (PLACEHOLDER_VALUE_REGEX.test(c)) return false;
      return true;
    };

    // Detect secondary Format No. separately (useful for QA/... department inference without overriding primary Doc No.)
    const formatNoMatch = headerText.match(/\bFormat\s*(?:No|Number|#)?\.?\s*[:\t]+\s*([A-Za-z0-9/_.-]{3,35})/i);
    const detectedFormatNo = formatNoMatch && isValidDocNoToken(formatNoMatch[1]) ? formatNoMatch[1].trim() : '';

    // 1. Document Number (check primary cover/header labels on first 3 pages first)
    const primaryDocNoRegex = /(?:APQR\s*(?:Document\s*)?(?:No|Number|#|ID)?|PQR\s*(?:Document\s*)?(?:No|Number|#|ID)?|SOP\s*(?:No|Number|#|ID)?|Document\s*(?:No|Number|#|ID)|Doc\s*(?:No|Number|#)|Specification\s*(?:No|Number|#)|Spec\s*(?:No|Number|#)|Protocol\s*(?:No|Number|#)|Report\s*(?:No|Number|#)|BMR\s*(?:No|Number|#)|BPR\s*(?:No|Number|#)|STP\s*(?:No|Number|#))\s*\.?\s*[:\t]+\s*([A-Za-z0-9/_.-]{3,40})/gi;
    const findPrimaryDocNo = (sourceText) => {
      let m;
      while ((m = primaryDocNoRegex.exec(sourceText)) !== null) {
        const candidate = (m[1] || '').trim();
        const preceding = sourceText.substring(Math.max(0, m.index - 25), m.index).toLowerCase();
        if (preceding.includes('supersedes') || preceding.includes('format')) continue;
        if (isValidDocNoToken(candidate)) return candidate;
      }
      return '';
    };

    const headerDocNo = findPrimaryDocNo(headerText);
    if (headerDocNo) {
      extracted.documentNumber = headerDocNo;
      confidence.documentNumber = { score: 0.96, level: 'High', source: 'header_pattern' };
    }

    // Check for Handover Note HO-XXXX or HND-XXXX
    if (!extracted.documentNumber) {
      const handoverMatch = headerText.match(/(?:Handover\s*(?:Note|No|#)?\s*(?:No)?\.?\s*[:\s-]*\s*)(HO-[0-9]{3,6}|HND-[A-Za-z0-9-]+)/i);
      if (handoverMatch && isValidDocNoToken(handoverMatch[1])) {
        extracted.documentNumber = handoverMatch[1].trim();
        confidence.documentNumber = { score: 0.95, level: 'High', source: 'handover_pattern' };
      }
    }

    // Check for Change Control, Deviation, or standard facility/PQR/SOP slash codes (e.g. MP/PQR/TB/24/001)
    if (!extracted.documentNumber) {
      const gxpSlashMatch = headerText.match(/\b([A-Z]{1,6}\/(?:PQR|APQR|SOP|BMR|BPR|SPEC|VAL|STP|QA|QC|QMS)\/[A-Z0-9/_.-]{2,30}|(?:CC|DEV|CAPA|HND|SOP|BMR|BPR|SPEC|VAL|PQR|APQR)[/-][A-Za-z0-9/_.-]{3,30}|HO-[0-9]{3,6})\b/i);
      if (gxpSlashMatch && isValidDocNoToken(gxpSlashMatch[1])) {
        extracted.documentNumber = gxpSlashMatch[1].trim();
        confidence.documentNumber = { score: 0.92, level: 'High', source: 'gxp_code_match' };
      }
    }

    // Fallback to Format No. ONLY if no primary document number exists
    if (!extracted.documentNumber && detectedFormatNo) {
      extracted.documentNumber = detectedFormatNo;
      confidence.documentNumber = { score: 0.78, level: 'Medium', source: 'format_no_fallback' };
    }

    // Fallback: table column Doc No. or next-line label
    if (!extracted.documentNumber) {
      const nextDoc = extractNextOrSameLineValue(headerText, ['APQR\\s*Document', 'PQR', 'Document', 'Doc\\.?', 'SOP', 'Protocol', 'BMR', 'BPR', 'Specification', 'Spec\\.?', 'Report'], 45);
      if (isValidDocNoToken(nextDoc)) {
        extracted.documentNumber = nextDoc;
        confidence.documentNumber = { score: 0.86, level: 'High', source: 'nextline_table_parser' };
      }
    }

    // Fallback across full text if still missing
    if (!extracted.documentNumber) {
      const bodyDocNo = findPrimaryDocNo(text);
      if (bodyDocNo) {
        extracted.documentNumber = bodyDocNo;
        confidence.documentNumber = { score: 0.82, level: 'Medium', source: 'body_pattern' };
      } else {
        const fallbackCode = text.match(/\b(SOP[/-][A-Za-z0-9/_.-]{3,30}|BMR[/-][A-Za-z0-9/_.-]{3,30}|BPR[/-][A-Za-z0-9/_.-]{3,30}|SPEC[/-][A-Za-z0-9/_.-]{3,30}|VAL[/-][A-Za-z0-9/_.-]{3,30}|PQR[/-][A-Za-z0-9/_.-]{3,30}|HO-[0-9]{3,6})\b/i);
        if (fallbackCode && isValidDocNoToken(fallbackCode[1])) {
          extracted.documentNumber = fallbackCode[1].trim();
          confidence.documentNumber = { score: 0.75, level: 'Medium', source: 'code_fallback' };
        }
      }
    }

    // Fallback: filename code pattern if not in text
    if (!extracted.documentNumber && originalFilename) {
      const fnMatch = originalFilename.match(/\b((?:APQR|PQR|SOP|BMR|BPR|SPEC|VAL|ATM|CAPA|DEV|CC|DOC|HND)[_-][A-Za-z0-9_-]{2,24})\b/i);
      if (fnMatch && isValidDocNoToken(fnMatch[1])) {
        extracted.documentNumber = fnMatch[1].toUpperCase();
        confidence.documentNumber = { score: 0.65, level: 'Medium', source: 'filename_pattern' };
      }
    }

    // 2. Version / Revision (strict word boundaries + explicit separator to avoid matching words like "over 2" or "Covered")
    const verMatch = headerText.match(/\b(?:Version|Rev(?:ision)?|Ver\.?)\s*(?:No\.?|Number|#)?\s*[:=\-\t]+\s*([vV]?[0-9]{1,2}(?:\.[0-9]{1,2})?)\b/i)
      || headerText.match(/\b(?:Version|Revision)\s+(?:No\.?\s*)?([vV]?[0-9]{1,2}(?:\.[0-9]{1,2})?)\b/i);
    if (verMatch) {
      extracted.version = verMatch[1].replace(/^[vV]/, '').trim();
      confidence.version = { score: 0.95, level: 'High', source: 'version_pattern' };
    } else if (/\b(v[0-9]{1,2}(?:\.[0-9]{1,2})?)\b/i.test(headerText)) {
      const vMatch = headerText.match(/\b(v[0-9]{1,2}(?:\.[0-9]{1,2})?)\b/i);
      extracted.version = vMatch[1].replace(/^v/i, '').trim();
      confidence.version = { score: 0.85, level: 'High', source: 'v_token' };
    }
    if (!extracted.version && extracted.documentNumber) {
      const revSuffix = extracted.documentNumber.match(/[-/_](?:Rev|Ver|v|R)([0-9]{1,2})$/i);
      if (revSuffix) {
        extracted.version = revSuffix[1].trim();
        confidence.version = { score: 0.82, level: 'Medium', source: 'docno_suffix' };
      }
    }
    if (!extracted.version && detectedFormatNo) {
      const fmtSuffix = detectedFormatNo.match(/[-/]([0-9]{2})$/);
      if (fmtSuffix) {
        extracted.version = fmtSuffix[1];
        confidence.version = { score: 0.68, level: 'Medium', source: 'format_revision' };
      }
    }

    // 3. Document Title (cover-page title blocks & explicit labels in first 3 pages)
    const titleBlockMatch = headerText.match(/Document\s*Title\s*[:\t]+\s*\n?([\s\S]*?)(?=(?:SOP\s*No|PQR\s*No|Effective\s*Date|Next\s*Review|Area|Department|Page\s*\d|Supersedes|1\.\s*OBJECTIVE|OBJECTIVE|$))/i)
      || headerText.match(/(?:^|\n)\s*Title\s*[:\t]+\s*\n?([\s\S]*?)(?=(?:SOP\s*No|PQR\s*No|Effective\s*Date|Next\s*Review|Area|Department|Page\s*\d|Supersedes|1\.\s*OBJECTIVE|OBJECTIVE|$))/i);
    if (titleBlockMatch && titleBlockMatch[1]) {
      const cleanTitle = titleBlockMatch[1]
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !/^(Page\s*\d|Department|Area|Supersedes)/i.test(l))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (isMeaningfulExtractedValue(cleanTitle) && cleanTitle.length >= 4) {
        extracted.title = cleanTitle;
        confidence.title = { score: 0.95, level: 'High', source: 'header_multiline' };
      }
    }

    // Cover-page formal GxP review/protocol title (e.g. "ANNUAL PRODUCT QUALITY REVIEW OF\nAmoxicillin & Potassium Clavulanate Tablets 1125 mg")
    if (!extracted.title) {
      const coverHeadingMatch = headerText.match(/\b((?:ANNUAL\s+PRODUCT\s+QUALITY\s+REVIEW|PRODUCT\s+QUALITY\s+REVIEW|STANDARD\s+OPERATING\s+PROCEDURE|VALIDATION\s+(?:PROTOCOL|REPORT)|PROCESS\s+VALIDATION\s+REPORT|CLEANING\s+VALIDATION\s+REPORT)\s+(?:OF|FOR)\s*[\r\n\s]+[^\r\n]{4,140})/i);
      if (coverHeadingMatch && coverHeadingMatch[1]) {
        extracted.title = coverHeadingMatch[1].replace(/\s+/g, ' ').trim();
        confidence.title = { score: 0.94, level: 'High', source: 'cover_heading' };
      }
    }

    // Handover Note title
    if (!extracted.title) {
      const handoverTitleMatch = headerText.match(/(Handover\s*Note\s*(?:HO-[0-9]{3,6}|HND-[A-Za-z0-9-]+)?)/i);
      if (handoverTitleMatch) {
        extracted.title = handoverTitleMatch[1].trim();
        confidence.title = { score: 0.92, level: 'High', source: 'handover_title' };
      }
    }

    // Single line Title
    if (!extracted.title) {
      const singleTitleMatch = headerText.match(/(?:Document\s*Title|Standard\s*Operating\s*Procedure|Subject|Title)\s*[:\t]+\s*([^\r\n]{4,140})/i);
      if (singleTitleMatch && isMeaningfulExtractedValue(singleTitleMatch[1])) {
        extracted.title = singleTitleMatch[1].trim();
        confidence.title = { score: 0.88, level: 'High', source: 'regex_single' };
      }
    }

    // Fallback to PDF Info Title, first meaningful page heading, or clean filename
    if (!extracted.title && pdfInfo?.Title && pdfInfo.Title.trim().length > 2 && !/^untitled$/i.test(pdfInfo.Title.trim())) {
      extracted.title = pdfInfo.Title.trim();
      confidence.title = { score: 0.78, level: 'Medium', source: 'pdf_info_dictionary' };
    } else if (!extracted.title && headerText.trim().length > 10) {
      const headingLine = headerText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length >= 6 && l.length <= 130 && !/^(page\s*\d|company\s*name|#xx)/i.test(l) && /[A-Za-z]{3,}/.test(l));
      if (headingLine) {
        extracted.title = headingLine.replace(/\s+/g, ' ').trim();
        confidence.title = { score: 0.72, level: 'Medium', source: 'first_heading_line' };
      }
    }
    if (!extracted.title && originalFilename) {
      extracted.title = originalFilename.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim();
      confidence.title = { score: 0.50, level: 'Low', source: 'filename_fallback' };
    }

    // 4. Explicit Document Type detection from Cover / Header
    if (/\b(?:annual\s+)?product\s+quality\s+review\b|\bapqr\b|\bpqr\s*(?:no|document)\b/i.test(headerText) || /\/PQR\//i.test(extracted.documentNumber || '')) {
      extracted.documentType = 'Product Quality Review (PQR)';
      confidence.documentType = { score: 0.96, level: 'High', source: 'header_doctype' };
    } else if (/handover\s*note|custody\s*handover/i.test(headerText) || /^(?:HO|HND)-/i.test(extracted.documentNumber || '')) {
      extracted.documentType = 'Custody Handover Note';
      confidence.documentType = { score: 0.95, level: 'High', source: 'header_doctype' };
    } else if (/batch\s+manufacturing\s+record|\bbmr\b/i.test(headerText) || /^BMR/i.test(extracted.documentNumber || '')) {
      extracted.documentType = 'Batch Manufacturing Record (BMR)';
      confidence.documentType = { score: 0.94, level: 'High', source: 'header_doctype' };
    } else if (/batch\s+packaging\s+record|\bbpr\b/i.test(headerText) || /^BPR/i.test(extracted.documentNumber || '')) {
      extracted.documentType = 'Batch Packaging Record (BPR)';
      confidence.documentType = { score: 0.94, level: 'High', source: 'header_doctype' };
    } else if (/validation\s+(?:protocol|report)/i.test(headerText) || /^VAL/i.test(extracted.documentNumber || '')) {
      extracted.documentType = 'Validation Protocol / Report';
      confidence.documentType = { score: 0.92, level: 'High', source: 'header_doctype' };
    } else if (/standard\s+operating\s+procedure|\bsop\s*(?:no|number)\b/i.test(headerText) || /^SOP/i.test(extracted.documentNumber || '')) {
      extracted.documentType = 'Standard Operating Procedure (SOP)';
      confidence.documentType = { score: 0.94, level: 'High', source: 'header_doctype' };
    } else if (/\bspecification\b/i.test(headerText) || /^SPEC/i.test(extracted.documentNumber || '')) {
      extracted.documentType = 'Specification (SPEC)';
      confidence.documentType = { score: 0.90, level: 'High', source: 'header_doctype' };
    } else if (/certificate\s+of\s+analysis|\bcoa\b/i.test(headerText)) {
      extracted.documentType = 'Certificate of Analysis (CoA)';
      confidence.documentType = { score: 0.90, level: 'High', source: 'header_doctype' };
    }

    // 5. Department (Header label -> Format/Doc prefix code -> Header keywords -> Master DB)
    const deptMatch = headerText.match(/\b(?:Department|Dept\.?)\s*[:\t]+\s*([^\r\n]{2,50})/i);
    if (deptMatch && isMeaningfulExtractedValue(deptMatch[1])) {
      const rawDept = deptMatch[1].trim().replace(/\s+(?:Page\s+No.*|SOP.*|PQR.*)$/i, '').trim();
      if (isMeaningfulExtractedValue(rawDept)) {
        extracted.department = rawDept;
        confidence.department = { score: 0.94, level: 'High', source: 'header_pattern' };
      }
    }
    if (!extracted.department) {
      const codeSignal = `${extracted.documentNumber || ''} ${detectedFormatNo}`.toUpperCase();
      if (/(?:^|\/|-)QA(?:\/|-|$)|PQR/.test(codeSignal)) {
        extracted.department = 'Quality Assurance';
        confidence.department = { score: 0.92, level: 'High', source: 'code_prefix_qa' };
      } else if (/(?:^|\/|-)QC(?:\/|-|$)/.test(codeSignal)) {
        extracted.department = 'Quality Control';
        confidence.department = { score: 0.92, level: 'High', source: 'code_prefix_qc' };
      } else if (/(?:^|\/|-)PRD(?:\/|-|$)|^BMR|^BPR/.test(codeSignal)) {
        extracted.department = 'Production';
        confidence.department = { score: 0.90, level: 'High', source: 'code_prefix_prd' };
      } else if (/(?:^|\/|-)EN(?:G)?(?:\/|-|$)/.test(codeSignal)) {
        extracted.department = 'Engineering';
        confidence.department = { score: 0.90, level: 'High', source: 'code_prefix_eng' };
      }
    }
    if (!extracted.department) {
      const knownDepts = [
        'Quality Assurance',
        'Quality Control',
        'Production',
        'Regulatory Affairs',
        'Microbiology',
        'Warehouse',
        'R&D',
        'Engineering',
        'Document Control'
      ];
      for (const d of knownDepts) {
        if (new RegExp('\\b' + d + '\\b', 'i').test(headerText)) {
          extracted.department = d;
          confidence.department = { score: 0.86, level: 'High', source: 'header_keyword' };
          break;
        }
      }
      if (!extracted.department && /\bQA\b/i.test(headerText)) {
        extracted.department = 'Quality Assurance';
        confidence.department = { score: 0.80, level: 'Medium', source: 'qa_abbreviation' };
      }
    }

    // 6. Dates: Combined "Effective / Mfg. Date" and "Review / Expiry Date"
    const effMatch = headerText.match(/(?:Effective\s*Date|Date\s*Effective|Date\s*of\s*Issue|Issue\s*Date|Approval\s*Date|Approved\s*Date)\s*[:\t]+\s*([^\r\n]{4,35})/i);
    if (effMatch) {
      const isoEff = parseToIsoDate(effMatch[1]);
      if (isoEff) {
        extracted.effectiveDate = isoEff;
        confidence.effectiveDate = { score: 0.94, level: 'High', source: 'effective_date_parser' };
      }
    }

    const mfgMatch = headerText.match(/(?:Manufacturing\s*Date|Mfg\.?\s*Date|Date\s*of\s*Mfg)\s*[:\t]+\s*([^\r\n]{4,35})/i);
    if (mfgMatch) {
      const isoMfg = parseToIsoDate(mfgMatch[1]);
      if (isoMfg) {
        extracted.manufacturingDate = isoMfg;
        if (!extracted.effectiveDate) {
          extracted.effectiveDate = isoMfg;
          confidence.effectiveDate = { score: 0.90, level: 'High', source: 'mfg_date_parser' };
        }
      }
    }

    const revMatch = headerText.match(/(?:Next\s*Review\s*(?:\r?\n)?Date|Review\s*Date|Next\s*Review\s*On)\s*[:\t]+\s*([^\r\n]{4,35})/i);
    if (revMatch) {
      const isoRev = parseToIsoDate(revMatch[1]);
      if (isoRev) {
        extracted.reviewDate = isoRev;
        confidence.reviewDate = { score: 0.94, level: 'High', source: 'review_date_parser' };
      }
    }

    const expMatch = headerText.match(/(?:Expiry\s*Date|Expiration\s*Date|Valid\s*Through|Valid\s*Until)\s*[:\t]+\s*([^\r\n]{4,35})/i);
    if (expMatch) {
      const isoExp = parseToIsoDate(expMatch[1]);
      if (isoExp) {
        extracted.expiryDate = isoExp;
        if (!extracted.reviewDate) {
          extracted.reviewDate = isoExp;
          confidence.reviewDate = { score: 0.90, level: 'High', source: 'expiry_date_parser' };
        }
      }
    }

    // 7. Signers (Prepared By, Reviewed By, Approved By) — ignore "Report Generated by: Admin"
    const extractRoleSigner = (sourceText, rolePattern) => {
      const rx = new RegExp(`\\b(?:${rolePattern})\\s*[:\\t\\r\\n-]+\\s*([^\\r\\n]{2,90})`, 'gi');
      let m;
      while ((m = rx.exec(sourceText)) !== null) {
        const before = sourceText.substring(Math.max(0, m.index - 25), m.index).toLowerCase();
        if (before.includes('report generated')) continue;
        const cleaned = cleanSignerName(m[1]);
        if (cleaned) {
          return { name: cleaned, rawLine: m[0] };
        }
      }
      return null;
    };

    const prepRes = extractRoleSigner(headerText, 'Prepared\\s*By|Author|Issued\\s*By|Handed\\s*over\\s*by');
    if (prepRes) {
      extracted.preparedBy = prepRes.name;
      confidence.preparedBy = { score: 0.92, level: 'High', source: 'signer_pattern' };
    }

    const revByRes = extractRoleSigner(headerText, 'Reviewed\\s*By|Checked\\s*By|Received\\s*By');
    if (revByRes) {
      extracted.reviewedBy = revByRes.name;
      confidence.reviewedBy = { score: 0.90, level: 'High', source: 'signer_pattern' };
    }

    const appByRes = extractRoleSigner(headerText, 'Approved\\s*By|Authorized\\s*By');
    if (appByRes) {
      extracted.approvedBy = appByRes.name;
      confidence.approvedBy = { score: 0.92, level: 'High', source: 'signer_pattern' };
      // If Effective Date was not explicitly labeled, infer from Approval row date when present
      if (!extracted.effectiveDate) {
        const approvalIso = parseToIsoDate(appByRes.rawLine);
        if (approvalIso) {
          extracted.effectiveDate = approvalIso;
          confidence.effectiveDate = { score: 0.72, level: 'Medium', source: 'approval_table_date' };
        }
      }
    }

    if (!extracted.preparedBy && pdfInfo?.Author && isMeaningfulExtractedValue(pdfInfo.Author)) {
      const cleanedAuthor = cleanSignerName(pdfInfo.Author);
      if (cleanedAuthor) {
        extracted.preparedBy = cleanedAuthor;
        confidence.preparedBy = { score: 0.68, level: 'Medium', source: 'pdf_info_author' };
      }
    }

    // 8. Product & Batch No. (BMR/BPR)
    const prodMatch = headerText.match(/(?:Product\s*(?:Name)?|Name\s*of\s*Product|Material\s*(?:Name)?)\s*[:\t]+\s*([^\r\n]{3,140})/i);
    if (prodMatch) {
      const cleanProd = prodMatch[1]
        .replace(/\s+(?:Page\s*\d+|PQR\s*No|Batch\s*No|Format\s*No).*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (isMeaningfulExtractedValue(cleanProd)) {
        extracted.product = cleanProd;
        confidence.product = { score: 0.94, level: 'High', source: 'header_pattern' };
      }
    }
    if (!extracted.product && extracted.title) {
      const ofProdMatch = extracted.title.match(/(?:REVIEW|PROTOCOL|RECORD|SPECIFICATION)\s+(?:OF|FOR)\s+(.{4,120})/i);
      if (ofProdMatch && isMeaningfulExtractedValue(ofProdMatch[1])) {
        extracted.product = ofProdMatch[1].replace(/\s+YEAR\s*[-–]?\s*\d{4}.*$/i, '').trim();
        confidence.product = { score: 0.88, level: 'High', source: 'title_product_inference' };
      }
    }

    const isValidBatchToken = (b) => {
      if (!b) return false;
      const cleanB = String(b).trim();
      if (cleanB.length < 3 || cleanB.length > 25) return false;
      if (PLACEHOLDER_VALUE_REGEX.test(cleanB)) return false;
      if (!/\d/.test(cleanB)) return false;
      return true;
    };

    const batchMatch = headerText.match(/(?:Batch\s*(?:No|Number|#)|Lot\s*(?:No|Number|#)|(?:BMR|BPR)\s*(?:Batch\s*)?(?:No|Number|#))\s*\.?\s*[:\t]+\s*([A-Za-z0-9/_-]{3,25})/i);
    if (batchMatch && isValidBatchToken(batchMatch[1])) {
      extracted.batchNumber = batchMatch[1].trim();
      confidence.batchNumber = { score: 0.92, level: 'High', source: 'header_pattern' };
    }

    // Multi-batch table scan (e.g. "Batch Manufactured" / "Batch Details" table rows)
    if (!extracted.batchNumber) {
      const batchSectionMatch = text.match(/(?:Batch(?:es)?\s*Manufactured|Batch\s*(?:Details|Summary|List)|List\s*of\s*Batches)[\s\S]{0,2200}/i);
      if (batchSectionMatch) {
        const tableSlice = batchSectionMatch[0];
        const foundBatches = [];
        const rowRx = /(?:^|\n)\s*\d{1,3}\s+([A-Z]{0,4}\d{4,10}[A-Z0-9-]*)\b/gm;
        let rm;
        while ((rm = rowRx.exec(tableSlice)) !== null) {
          const tok = rm[1].trim();
          if (isValidBatchToken(tok) && !/^(?:19|20)\d{2}$/.test(tok) && !foundBatches.includes(tok)) {
            foundBatches.push(tok);
            if (foundBatches.length >= 5) break;
          }
        }
        if (foundBatches.length === 0) {
          const gluedRowRx = /(?:^|\n)\s*\d{1,3}([A-Z]{0,3}\d{5,9})(?=\d{2}[/-]\d{4}|\D)/gm;
          while ((rm = gluedRowRx.exec(tableSlice)) !== null) {
            const tok = rm[1].trim();
            if (isValidBatchToken(tok) && !foundBatches.includes(tok)) {
              foundBatches.push(tok);
              if (foundBatches.length >= 5) break;
            }
          }
        }
        if (foundBatches.length > 0) {
          extracted.batchNumber = foundBatches.join(', ');
          confidence.batchNumber = { score: 0.82, level: 'Medium', source: 'batch_table_list' };
        }
      }
    }

    // 9. Table / Next-Line Key-Value Extraction Pass (header-scoped) for remaining missing fields
    if (!extracted.department) {
      const nextDept = extractNextOrSameLineValue(headerText, ['Department', 'Dept\\.?', 'Function', 'Division'], 50);
      if (isMeaningfulExtractedValue(nextDept)) {
        extracted.department = nextDept;
        confidence.department = { score: 0.85, level: 'High', source: 'nextline_table_parser' };
      }
    }
    if (!extracted.product) {
      const nextProd = extractNextOrSameLineValue(headerText, ['Product', 'Product\\s*Name', 'Material', 'Drug\\s*Product'], 120);
      if (isMeaningfulExtractedValue(nextProd)) {
        extracted.product = nextProd;
        confidence.product = { score: 0.85, level: 'High', source: 'nextline_table_parser' };
      }
    }
    if (!extracted.batchNumber) {
      const nextBatch = extractNextOrSameLineValue(headerText, ['Batch', 'Batch\\s*No\\.?', 'Lot', 'Lot\\s*No\\.?', 'BMR\\s*No\\.?', 'BPR\\s*No\\.?'], 35);
      if (isValidBatchToken(nextBatch)) {
        extracted.batchNumber = nextBatch;
        confidence.batchNumber = { score: 0.85, level: 'High', source: 'nextline_table_parser' };
      }
    }
    if (!extracted.effectiveDate) {
      const nextEff = extractNextOrSameLineValue(headerText, ['Effective\\s*Date', 'Date\\s*of\\s*Issue', 'Issued\\s*Date', 'Mfg\\.?\\s*Date', 'Manufacturing\\s*Date'], 35);
      const iso = parseToIsoDate(nextEff);
      if (iso) {
        extracted.effectiveDate = iso;
        confidence.effectiveDate = { score: 0.85, level: 'High', source: 'nextline_date_parser' };
      }
    }
    if (!extracted.reviewDate) {
      const nextRev = extractNextOrSameLineValue(headerText, ['Next\\s*Review\\s*Date', 'Review\\s*Date', 'Revision\\s*Due', 'Expiry\\s*Date', 'Expiration\\s*Date', 'Valid\\s*Through'], 35);
      const iso = parseToIsoDate(nextRev);
      if (iso) {
        extracted.reviewDate = iso;
        confidence.reviewDate = { score: 0.85, level: 'High', source: 'nextline_date_parser' };
      }
    }
    if (!extracted.preparedBy) {
      const nextPrep = cleanSignerName(extractNextOrSameLineValue(headerText, ['Prepared\\s*By', 'Author', 'Initiated\\s*By'], 70));
      if (nextPrep) {
        extracted.preparedBy = nextPrep;
        confidence.preparedBy = { score: 0.84, level: 'Medium', source: 'nextline_signer_parser' };
      }
    }
    if (!extracted.reviewedBy) {
      const nextRevBy = cleanSignerName(extractNextOrSameLineValue(headerText, ['Reviewed\\s*By', 'Checked\\s*By'], 70));
      if (nextRevBy) {
        extracted.reviewedBy = nextRevBy;
        confidence.reviewedBy = { score: 0.84, level: 'Medium', source: 'nextline_signer_parser' };
      }
    }
    if (!extracted.approvedBy) {
      const nextAppBy = cleanSignerName(extractNextOrSameLineValue(headerText, ['Approved\\s*By', 'Authorized\\s*By'], 70));
      if (nextAppBy) {
        extracted.approvedBy = nextAppBy;
        confidence.approvedBy = { score: 0.84, level: 'Medium', source: 'nextline_signer_parser' };
      }
    }

    // 10. Match against Live MongoDB Master Data (Departments, Products, Document Types)
    const dbDepartments = masterContext.departments || [];
    if (extracted.department && dbDepartments.length > 0) {
      const dLow = extracted.department.toLowerCase();
      const matchedDept = dbDepartments.find(
        (d) =>
          d.name?.toLowerCase() === dLow ||
          d.code?.toLowerCase() === dLow ||
          dLow.includes(d.name?.toLowerCase() || '__')
      );
      if (matchedDept) {
        extracted.department = matchedDept.name;
        confidence.department = { score: 0.95, level: 'High', source: 'master_db_match' };
      }
    } else if (!extracted.department && dbDepartments.length > 0) {
      const matchedInHeader = dbDepartments.find(
        (d) => (d.name && headerLow.includes(d.name.toLowerCase())) || (d.code && new RegExp(`\\b${d.code}\\b`, 'i').test(headerText))
      );
      if (matchedInHeader) {
        extracted.department = matchedInHeader.name;
        confidence.department = { score: 0.88, level: 'High', source: 'master_db_scan' };
      }
    }

    const dbProducts = masterContext.products || [];
    if (!extracted.product && dbProducts.length > 0) {
      const matchedProd = dbProducts.find((p) => p.name && headerLow.includes(p.name.toLowerCase()));
      if (matchedProd) {
        extracted.product = matchedProd.name;
        confidence.product = { score: 0.90, level: 'High', source: 'master_product_match' };
      }
    }

    // 11. Optional Dynamic Gemini AI Multimodal Structured Header Extraction (PDF + Scan Vision)
    const mimeType = isPdf
      ? 'application/pdf'
      : lowerPath.endsWith('.png')
      ? 'image/png'
      : /\.jpe?g$/i.test(lowerPath)
      ? 'image/jpeg'
      : '';

    const aiFields = await callGeminiStructuredExtract({
      fileBuffer: dataBuffer,
      mimeType,
      extractedText: text,
      originalFilename,
      masterContext
    });

    if (aiFields) {
      extractionSource = `${extractionSource}+gemini-ai`;
      const mergeStr = (key) => {
        const val = typeof aiFields[key] === 'string' ? aiFields[key].trim() : '';
        if (val && isMeaningfulExtractedValue(val) && (!extracted[key] || (confidence[key]?.score || 0) < 0.8)) {
          extracted[key] = val;
          confidence[key] = { score: 0.93, level: 'High', source: 'gemini_ai' };
        }
      };
      const mergeDate = (key) => {
        const iso = parseToIsoDate(aiFields[key]);
        if (iso && (!extracted[key] || (confidence[key]?.score || 0) < 0.8)) {
          extracted[key] = iso;
          confidence[key] = { score: 0.92, level: 'High', source: 'gemini_ai' };
        }
      };
      ['documentNumber', 'title', 'version', 'department', 'product', 'batchNumber', 'preparedBy', 'reviewedBy', 'approvedBy', 'documentType'].forEach(mergeStr);
      ['effectiveDate', 'reviewDate'].forEach(mergeDate);
    }

    // Reconcile final values & guarantee honest confidence (empty values ALWAYS have score 0 / Low)
    const allFields = [
      'documentNumber', 'title', 'version', 'effectiveDate', 'reviewDate',
      'department', 'product', 'batchNumber', 'preparedBy', 'reviewedBy', 'approvedBy',
      'documentType', 'manufacturingDate', 'expiryDate'
    ];
    allFields.forEach((f) => {
      const val = typeof extracted[f] === 'string' ? extracted[f].trim() : extracted[f];
      if (!val || PLACEHOLDER_VALUE_REGEX.test(String(val))) {
        extracted[f] = '';
        confidence[f] = { score: 0.0, level: 'Low', source: 'not_detected' };
      } else {
        extracted[f] = String(val);
        const c = confidence[f] || { score: 0.5, level: 'Low', source: 'unknown' };
        const score = Math.max(0, Math.min(1, Number(c.score) || 0));
        const level = score >= 0.85 ? 'High' : score >= 0.6 ? 'Medium' : 'Low';
        confidence[f] = { ...c, score, level };
      }
    });

    return {
      success: true,
      numPages,
      textPreview: text.substring(0, 2000),
      ocrFullText: text.substring(0, 120000),
      ocrPages,
      rawValues: extracted,
      confidenceScores: confidence,
      extractionSource,
      validation: {
        isValid: true,
        isPdf,
        hasTextLayer,
        isScannedImagePdf,
        numPages,
        fileSizeBytes: dataBuffer.length
      }
    };
  } catch (error) {
    console.error('[PDF Extraction Error]', error.message);
    return {
      success: false,
      error: error.message,
      numPages: 1,
      rawValues: {},
      confidenceScores: {},
      extractionSource: 'manual'
    };
  }
};
