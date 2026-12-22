import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pdfParse from 'pdf-parse';
import Document from '../models/Document.js';
import SystemSetting from '../models/SystemSetting.js';
import '../models/User.js';
import '../models/StorageLocation.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { extractPdfRawText, normalizeText } from '../services/extractionService.js';
import { logAuditEvent } from '../services/auditService.js';
import { AUDIT_ACTIONS } from '../constants/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadsDir = path.resolve(__dirname, '../uploads');

const GEMINI_MODELS = [
  process.env.GEMINI_MODEL,
  'gemini-3.6-flash',
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-3.7-flash'
].filter(Boolean);

const extractDocumentTextForAI = async (doc) => {
  if (!doc?.fileUrl) return { text: '', pdfBase64: null };

  const safeFilename = path.basename(doc.fileUrl);
  const filePath = path.join(uploadsDir, safeFilename);
  if (!fs.existsSync(filePath)) {
    return { text: '', pdfBase64: null };
  }

  try {
    const buffer = fs.readFileSync(filePath);
    let parsedText = '';

    try {
      const pdfData = await Promise.race([
        pdfParse(buffer),
        new Promise((_, reject) => setTimeout(() => reject(new Error('PDF parse timeout')), 3000))
      ]);
      if (pdfData?.text) {
        parsedText = normalizeText(pdfData.text).trim();
      }
    } catch {
      // Fallback to custom stream extractor below
    }

    const streamText = normalizeText(extractPdfRawText(buffer)).trim();
    const combinedText = parsedText.length >= streamText.length
      ? parsedText
      : `${streamText}\n${parsedText}`.trim();

    if (combinedText.length >= 60) {
      return { text: combinedText.slice(0, 18000), pdfBase64: null };
    }

    // Scanned/image-based PDF fallback (under 8MB)
    const pdfBase64 = buffer.length <= 8 * 1024 * 1024 ? buffer.toString('base64') : null;
    return { text: combinedText, pdfBase64 };
  } catch (err) {
    console.warn('[AI Assistant] Failed reading PDF file:', err.message);
    return { text: '', pdfBase64: null };
  }
};

const formatCleanStructuredText = (rawText) => {
  if (!rawText) return '';
  return rawText
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
};

const callGeminiAssistant = async ({ apiKey, systemPrompt, userPrompt, pdfBase64 }) => {
  const parts = [{ text: `${systemPrompt}\n\nUser Question: ${userPrompt}` }];
  if (pdfBase64) {
    parts.push({
      inline_data: {
        mime_type: 'application/pdf',
        data: pdfBase64
      }
    });
  }

  let lastError = 'Gemini API request failed';

  for (const model of GEMINI_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 2048
          }
        })
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const text = data?.candidates?.[0]?.content?.parts
          ?.filter((p) => !p.thought && p.text)
          .map((p) => p.text)
          .join('')
          .trim();
        if (text) return formatCleanStructuredText(text);
        lastError = 'Empty response received from Gemini model.';
        continue;
      }

      lastError = data?.error?.message || `HTTP ${res.status}`;
      // Try next fallback model on unsupported/not-found or transient capacity/rate errors
      if (res.status !== 404 && res.status !== 400 && res.status !== 429 && res.status < 500) {
        break;
      }
    } catch (err) {
      lastError = err.message || 'Gemini request failed';
    }
  }

  throw new Error(lastError);
};

export const askDocumentAssistant = async (req, res, next) => {
  try {
    const { documentId, documentIds = [], prompt, mode = 'qa' } = req.body;

    const targetIds = Array.isArray(documentIds) && documentIds.length > 0
      ? documentIds
      : documentId
      ? [documentId]
      : [];

    if (targetIds.length === 0 || !prompt) {
      return sendError(res, 'Document ID(s) and user prompt are required', 400);
    }

    const docs = await Document.find({ _id: { $in: targetIds } })
      .populate('currentCustodian', 'name department')
      .populate('storageLocation', 'code building area');

    if (!docs.length) {
      return sendError(res, 'Document not found or access denied', 404);
    }

    const doc = docs[0];
    const settings = await SystemSetting.findOne().lean();
    const sendPassagesOnly = settings?.aiSendPassagesOnly ?? true;
    const geminiKey = process.env.GEMINI_API_KEY?.trim();

    if (!geminiKey) {
      return sendSuccess(res, 'AI Assistant Status', {
        configured: false,
        message: 'AI service is not configured. Please set GEMINI_API_KEY in backend environment.',
        documentContext: {
          documentNumber: doc.documentNumber,
          title: doc.title,
          version: doc.version,
          department: doc.department
        },
        mode
      });
    }

    let combinedTextParts = [];
    let primaryPdfBase64 = null;

    for (const d of docs) {
      if (Array.isArray(d.ocrPages) && d.ocrPages.length > 0) {
        const pageChunks = d.ocrPages
          .slice(0, 15)
          .map((p) => `[${d.documentNumber} | Page ${p.pageNumber}]: ${(p.text || '').slice(0, 1400)}`)
          .join('\n');
        combinedTextParts.push(pageChunks);
      } else {
        const { text: pdfText, pdfBase64 } = await extractDocumentTextForAI(d);
        if (pdfText) combinedTextParts.push(`[${d.documentNumber} | Page 1]:\n${pdfText.slice(0, 12000)}`);
        if (!sendPassagesOnly && pdfBase64 && !primaryPdfBase64 && docs.length === 1) {
          primaryPdfBase64 = pdfBase64;
        }
      }
    }

    const metadataBlock = docs
      .map((d) =>
        [
          `Document Number: ${d.documentNumber} (Rev ${d.version})`,
          `Title: ${d.title}`,
          `Type: ${d.documentType} | Dept: ${d.department} | Batch Category: ${d.batchCategory || 'Commercial'}`,
          `Product: ${d.product || 'N/A'} | Batch: ${d.batchNumber || 'N/A'}`,
          `Status: ${d.status} | Physical: ${d.physicalStatus}`,
          `Custodian: ${d.currentCustodian?.name || 'Unassigned'} | Vault: ${d.positionCode || d.storageLocation?.code || 'N/A'}`
        ].join(' | ')
      )
      .join('\n');

    const systemPrompt = [
      'You are DocuShield AI, a GxP pharmaceutical document compliance assistant.',
      'Answer strictly using ONLY the controlled document metadata and page text provided below.',
      'Whenever referencing a fact from a page, cite the page number cleanly as [p. N] (e.g., [p. 2]).',
      'RESPONSE STYLE RULES (STRICT):',
      '- Keep answers concise and under 110 words.',
      '- Use Summary + numbered Key Points.',
      '- Do NOT use markdown ** or ## syntax. Use plain text and numbered points only.',
      '- If comparing multiple documents, list key differences clearly by Document Number.',
      '',
      '=== DOCUMENT METADATA ===',
      metadataBlock,
      '',
      '=== EXTRACTED PAGE TEXT ===',
      combinedTextParts.join('\n\n') || '(No selectable text extracted from document; refer to metadata above.)'
    ].join('\n');

    const aiResponse = await callGeminiAssistant({
      apiKey: geminiKey,
      systemPrompt,
      userPrompt: prompt.trim(),
      pdfBase64: primaryPdfBase64
    });

    const citations = [];
    const seenPages = new Set();
    const pageMatches = [...aiResponse.matchAll(/(?:\[p\.\s*|Page\s+)(\d+)\]?/gi)];
    for (const m of pageMatches) {
      const pn = parseInt(m[1], 10);
      if (!Number.isNaN(pn) && !seenPages.has(pn)) {
        seenPages.add(pn);
        citations.push({ pageNumber: pn, documentId: doc._id, documentNumber: doc.documentNumber });
      }
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.AI_CHAT,
      entity: 'Document',
      entityId: doc._id,
      details: `AI Assistant query on ${docs.map((d) => d.documentNumber).join(', ')}: "${prompt.trim().slice(0, 120)}"`,
      metadata: { documentIds: targetIds, citations, sendPassagesOnly },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Assistant response', {
      configured: true,
      mode,
      response: aiResponse,
      citations,
      aiProvider: settings?.aiProvider || 'gemini'
    });
  } catch (error) {
    console.error('[AI Assistant Error]', error.message);
    return sendSuccess(res, 'AI Assistant Error Fallback', {
      configured: true,
      response: `Unable to generate AI response right now (${error.message}). Please verify your GEMINI_API_KEY and network access on the backend server.`
    });
  }
};

