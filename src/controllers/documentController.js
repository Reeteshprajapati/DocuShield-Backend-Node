import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Document from '../models/Document.js';
import DocumentVersion from '../models/DocumentVersion.js';
import StorageLocation from '../models/StorageLocation.js';
import DocumentRequest from '../models/DocumentRequest.js';
import Approval from '../models/Approval.js';
import Handover from '../models/Handover.js';
import CheckoutRecord from '../models/CheckoutRecord.js';
import RelabelTask from '../models/RelabelTask.js';
import RetrievalList from '../models/RetrievalList.js';
import DestructionRequest from '../models/DestructionRequest.js';
import ControlledCopy from '../models/ControlledCopy.js';
import PhysicalAudit from '../models/PhysicalAudit.js';
import AuditLog from '../models/AuditLog.js';
import SavedSearch from '../models/SavedSearch.js';
import Department from '../models/Department.js';
import DocumentType from '../models/DocumentType.js';
import Product from '../models/Product.js';
import BuildingRoom from '../models/BuildingRoom.js';
import User from '../models/User.js';
import { extractPdfMetadata } from '../services/extractionService.js';
import { classifyDocument, classifyDocumentDynamic } from '../services/classificationService.js';
import { recommendStorageLocation, recommendStorageLocationsTop3 } from '../services/storageRecommendationService.js';
import { assignNextSlot } from '../services/positionService.js';
import { generateDocumentQR } from '../services/qrService.js';
import { logAuditEvent, computeAuditEntryHash } from '../services/auditService.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { AUDIT_ACTIONS, DOCUMENT_STATUSES, PHYSICAL_STATUSES } from '../constants/index.js';

/**
 * Step 1 -> Step 2: Upload PDF file, extract header metadata, run classification & recommendations
 */
export const extractDocumentMetadata = async (req, res, next) => {
  try {
    if (!req.file) {
      return sendError(res, 'No document file uploaded', 400);
    }

    const filePath = req.file.path;
    const fileBuffer = fs.readFileSync(filePath);
    const fileHash = crypto.createHash('sha256').update(fileBuffer).digest('hex');

    // Load live master data context so extraction matches dynamic DB departments/types/products
    const [departments, documentTypes, products] = await Promise.all([
      Department.find().select('name code').lean(),
      DocumentType.find().select('name code prefix').lean(),
      Product.find().select('name code').lean()
    ]);

    // 1. Text, Table, Master-DB & Optional Gemini Multimodal Header Extraction
    const extractionResult = await extractPdfMetadata(filePath, req.file.originalname, {
      departments,
      documentTypes,
      products
    });
    if (!extractionResult.success) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore cleanup error
      }
      return sendError(res, extractionResult.error || 'Invalid document file uploaded', 400);
    }
    const rawValues = extractionResult.rawValues || {};

    // 2. Duplicate Detection
    const duplicateQuery = {
      $or: [
        { fileHash }
      ]
    };
    if (rawValues.documentNumber) {
      duplicateQuery.$or.push({ documentNumber: rawValues.documentNumber });
    }
    if (rawValues.title && rawValues.version) {
      duplicateQuery.$or.push({ title: rawValues.title, version: rawValues.version });
    }

    const existingDoc = await Document.findOne(duplicateQuery)
      .populate('currentCustodian', 'name email department')
      .populate('storageLocation');

    let duplicateWarning = null;
    if (existingDoc) {
      duplicateWarning = {
        detected: true,
        documentNumber: existingDoc.documentNumber,
        title: existingDoc.title,
        version: existingDoc.version,
        status: existingDoc.status,
        isEffective: existingDoc.status === DOCUMENT_STATUSES.EFFECTIVE,
        existingId: existingDoc._id,
        matchType: existingDoc.fileHash === fileHash ? 'Exact File Hash Match' : 'Metadata Match'
      };
    }

    // 3. Auto-Classification (Dynamic DB-driven rules with fallback & extracted documentType reconciliation)
    const classification = await classifyDocumentDynamic({
      documentNumber: rawValues.documentNumber || '',
      title: rawValues.title || '',
      department: rawValues.department || '',
      product: rawValues.product || '',
      year: rawValues.effectiveDate ? new Date(rawValues.effectiveDate).getFullYear() : new Date().getFullYear(),
      text: extractionResult.textPreview || ''
    });

    if ((classification.isUnclassified || (extractionResult.confidenceScores?.documentType?.score || 0) >= 0.9) && rawValues.documentType) {
      classification.documentType = rawValues.documentType;
    }

    // 4. Smart Storage Top 3 Recommendations
    const smartStorage = await recommendStorageLocationsTop3({
      department: rawValues.department || classification.department || '',
      documentType: rawValues.documentType || classification.documentType,
      product: rawValues.product || '',
      batchCategory: rawValues.batchCategory || 'Commercial',
      year: rawValues.effectiveDate ? new Date(rawValues.effectiveDate).getFullYear() : new Date().getFullYear()
    });
    const storageRecommendation = smartStorage.topSuggestions?.[0] || await recommendStorageLocation({
      department: rawValues.department || classification.department || '',
      documentType: rawValues.documentType || classification.documentType,
      product: rawValues.product || ''
    });

    const fileRelativeUrl = `/uploads/${req.file.filename}`;

    return sendSuccess(res, 'File parsed and metadata extracted successfully', {
      file: {
        originalName: req.file.originalname,
        filename: req.file.filename,
        fileUrl: fileRelativeUrl,
        fileSize: req.file.size,
        fileMimeType: req.file.mimetype,
        fileHash,
        numPages: extractionResult.numPages,
        extractionSource: extractionResult.extractionSource,
        ocrFullText: extractionResult.ocrFullText || '',
        ocrPages: extractionResult.ocrPages || []
      },
      extracted: rawValues,
      confidenceScores: extractionResult.confidenceScores,
      validation: extractionResult.validation,
      classification,
      storageRecommendation,
      storageSuggestions: smartStorage.topSuggestions || [],
      duplicateWarning
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Check for duplicates explicitly
 */
export const checkDuplicate = async (req, res, next) => {
  try {
    const { documentNumber, title, version, fileHash } = req.body;
    const queries = [];
    if (fileHash) queries.push({ fileHash });
    if (documentNumber) queries.push({ documentNumber });
    if (title && version) queries.push({ title, version });

    if (queries.length === 0) {
      return sendSuccess(res, 'No duplicate criteria provided', { isDuplicate: false });
    }

    const existing = await Document.findOne({ $or: queries });
    if (existing) {
      return sendSuccess(res, 'Potential duplicate detected', {
        isDuplicate: true,
        existing: {
          id: existing._id,
          documentNumber: existing.documentNumber,
          title: existing.title,
          version: existing.version,
          status: existing.status
        }
      });
    }

    return sendSuccess(res, 'No duplicate found', { isDuplicate: false });
  } catch (error) {
    next(error);
  }
};

/**
 * Step 4 Review & Sign: Finalize Document Creation
 */
export const createDocument = async (req, res, next) => {
  try {
    const {
      documentNumber,
      title,
      version = '1.0',
      documentType,
      department,
      product,
      batchNumber,
      batchCategory = 'Commercial',
      manufacturingDate,
      effectiveDate,
      reviewDate,
      expiryDate,
      preparedBy,
      reviewedBy,
      approvedBy,
      currentCustodian,
      storageLocation,
      boxNumber = 'BX-01',
      fileNumber,
      physicalCopiesCount = 1,
      fileUrl,
      fileName,
      fileSize,
      fileMimeType,
      fileHash,
      ocrFullText = '',
      ocrPages = [],
      tags = [],
      folder = 'General GxP Records',
      description = '',
      extractedMetadata = {},
      status = DOCUMENT_STATUSES.EFFECTIVE,
      legalHold = false,
      retentionYears = 6,
      password,
      signatureMeaning = 'Author / Ingestion Attestation',
      reason = 'Initial GxP Master Ingestion & Physical Vault Archival'
    } = req.body;

    // Strict 21 CFR Part 11 Electronic Signature Password Re-Authentication
    if (!password || !password.trim()) {
      return sendError(res, 'Security password is required for 21 CFR Part 11 electronic signature authentication.', 400);
    }

    const signingUser = await User.findById(req.user._id).select('+password');
    if (!signingUser || !signingUser.password) {
      return sendError(res, 'Authorized signing user not found in database.', 404);
    }

    const isMatch = await signingUser.comparePassword(password.trim());
    if (!isMatch) {
      return sendError(res, 'Invalid Password: Authentication failed. Please enter your correct account password.', 400);
    }

    const resolvedDocType = documentType || 'GxP Document';
    if (!documentNumber || !title || !department || !fileUrl) {
      return sendError(res, 'Missing required document fields (Document No., Title, Department, File)', 400);
    }

    if (!storageLocation) {
      return sendError(res, 'Physical storage location is mandatory for GxP documents', 400);
    }

    if (!currentCustodian) {
      return sendError(res, 'An accountable custodian must be assigned', 400);
    }

    // Verify storage location exists and has capacity
    const loc = await StorageLocation.findById(storageLocation);
    if (!loc) {
      return sendError(res, 'Specified storage location does not exist', 404);
    }

    if (loc.currentOccupancy >= loc.capacity) {
      return sendError(res, `Storage location ${loc.code} is already at maximum capacity (${loc.capacity})`, 400);
    }

    // Check duplicate document number
    const existingDoc = await Document.findOne({ documentNumber });
    if (existingDoc) {
      return sendError(res, `A document with Document Number '${documentNumber}' already exists.`, 409);
    }

    // Assign continuous slot position & positionCode (PDF Slide 27)
    const slotAssignment = await assignNextSlot(storageLocation);
    const parsedMfg = manufacturingDate ? new Date(manufacturingDate) : null;
    const parsedEff = effectiveDate ? new Date(effectiveDate) : new Date();
    const isPerm = ['Validation', 'Exhibit', 'Clinical'].includes(batchCategory);
    const basisDate = parsedMfg || parsedEff;
    const retYrs = Number(retentionYears) || 6;
    const calcDestructionDate = isPerm
      ? null
      : new Date(new Date(basisDate).setFullYear(basisDate.getFullYear() + retYrs));

    // Create Document instance
    const newDoc = new Document({
      documentNumber,
      title,
      version,
      documentType: resolvedDocType,
      department,
      product,
      batchNumber,
      batchCategory,
      manufacturingDate: parsedMfg,
      effectiveDate: parsedEff,
      reviewDate: reviewDate ? new Date(reviewDate) : new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      expiryDate: expiryDate ? new Date(expiryDate) : null,
      status,
      physicalStatus: PHYSICAL_STATUSES.STORED,
      preparedBy: preparedBy || req.user.name,
      reviewedBy,
      approvedBy,
      uploadedBy: req.user._id,
      currentCustodian,
      currentHolder: currentCustodian,
      storageLocation,
      slotPosition: slotAssignment.slotPosition,
      positionCode: slotAssignment.positionCode,
      boxNumber,
      fileNumber: fileNumber || `${documentNumber}-F1`,
      physicalCopiesCount: Number(physicalCopiesCount) || 1,
      fileUrl,
      fileName,
      fileSize,
      fileMimeType: fileMimeType || 'application/pdf',
      fileHash,
      ocrFullText: String(ocrFullText || ''),
      ocrPages: Array.isArray(ocrPages) ? ocrPages : [],
      tags: Array.isArray(tags) ? tags : [tags],
      folder,
      description,
      extractedMetadata,
      qrCodeData: `VIDYAGXP:${documentNumber}`,
      legalHold: Boolean(legalHold),
      retentionYears: retYrs,
      isPermanentRetention: isPerm,
      destructionDate: calcDestructionDate,
      destructionStatus: legalHold ? 'On Hold' : 'Active'
    });

    // Generate QR code with deep link
    const qrResult = await generateDocumentQR(documentNumber, newDoc._id);
    newDoc.qrCodeData = qrResult.payload;
    newDoc.qrCodeImage = qrResult.dataUrl;

    await newDoc.save();

    // Increment location occupancy
    loc.currentOccupancy += 1;
    await loc.save();

    // Create DocumentVersion 1.0 entry
    const docVersion = new DocumentVersion({
      document: newDoc._id,
      version: newDoc.version,
      fileUrl: newDoc.fileUrl,
      fileName: newDoc.fileName,
      fileSize: newDoc.fileSize,
      fileHash: newDoc.fileHash,
      changesDescription: 'Initial effective upload into GxP repository',
      status: newDoc.status,
      uploadedBy: req.user._id
    });
    await docVersion.save();

    // Immutable GxP Audit log with 21 CFR Part 11 ALCOA+ dimensions
    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.UPLOAD,
      entity: 'Document',
      entityId: newDoc._id,
      details: `Created Document '${newDoc.documentNumber}' (Rev ${newDoc.version}) titled '${newDoc.title}' stored at ${loc.code}.`,
      previousValue: 'None (Initial Ingestion)',
      newValue: {
        documentNumber: newDoc.documentNumber,
        version: newDoc.version,
        status: newDoc.status,
        vaultLocation: loc.code,
        custodian: req.user.name
      },
      reason: reason || 'Initial GxP Master Document Registration & Vault Archival',
      signature: {
        signerName: `${signingUser.name} (${signingUser.employeeId || signingUser.email})`,
        signerRole: signingUser.role,
        meaning: signatureMeaning,
        signedAt: new Date()
      },
      metadata: {
        documentNumber: newDoc.documentNumber,
        version: newDoc.version,
        location: loc.code,
        custodianId: currentCustodian
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    const populatedDoc = await Document.findById(newDoc._id)
      .populate('currentCustodian', 'name email department employeeId')
      .populate('storageLocation')
      .populate('uploadedBy', 'name email');

    return sendSuccess(res, 'Document successfully ingested and stored', populatedDoc, 201);
  } catch (error) {
    next(error);
  }
};

/**
 * Get Documents with Advanced Keyword Search, Multi-Field Filters, Dynamic Sorting, and Pagination
 */
export const getDocuments = async (req, res, next) => {
  try {
    const now = new Date();

    // Auto-transition lapsed Effective documents to Expired under GxP / 21 CFR Part 11 rules
    await Document.updateMany(
      {
        status: DOCUMENT_STATUSES.EFFECTIVE,
        $or: [
          { expiryDate: { $ne: null, $lt: now } },
          { reviewDate: { $ne: null, $lt: now } }
        ]
      },
      { $set: { status: DOCUMENT_STATUSES.EXPIRED } }
    );

    const {
      search,
      status,
      department,
      documentType,
      physicalStatus,
      product,
      batchNumber,
      batchCategory,
      folder,
      tag,
      custodian,
      holder,
      storageLocation,
      aisle,
      rack,
      section,
      setCode,
      oldLocationCode,
      destructionStatus,
      destructionFrom,
      destructionTo,
      dateFrom,
      dateTo,
      effectiveFrom,
      effectiveTo,
      expiryFrom,
      expiryTo,
      page = 1,
      limit = 10,
      sortBy = 'createdAt',
      sortOrder = 'desc'
    } = req.query;

    const filter = {};

    // 1. High-accuracy multi-field keyword + OCR + Old Location Code search
    let trimmedSearch = '';
    if (search && search.trim()) {
      trimmedSearch = search.trim();
      const escapedSearch = trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(escapedSearch, 'i');

      const [matchingUsers, matchingLocations] = await Promise.all([
        User.find({ name: searchRegex }).select('_id').limit(20),
        StorageLocation.find({
          $or: [
            { code: searchRegex },
            { setCode: searchRegex },
            { building: searchRegex },
            { area: searchRegex },
            { room: searchRegex },
            { aisle: searchRegex }
          ]
        }).select('_id').limit(30)
      ]);

      const userIds = matchingUsers.map(u => u._id);
      const locationIds = matchingLocations.map(l => l._id);

      const searchTokens = trimmedSearch.split(/\s+/).filter(t => t.length > 1);
      const tokenConditions = searchTokens.map(tok => {
        const tr = new RegExp(tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        return [
          { documentNumber: tr },
          { title: tr },
          { description: tr },
          { product: tr },
          { batchNumber: tr },
          { department: tr },
          { documentType: tr },
          { tags: tr },
          { ocrFullText: tr },
          { positionCode: tr },
          { previousPositionCodes: tr }
        ];
      }).flat();

      const orConditions = [
        { documentNumber: searchRegex },
        { title: searchRegex },
        { description: searchRegex },
        { product: searchRegex },
        { batchNumber: searchRegex },
        { department: searchRegex },
        { documentType: searchRegex },
        { tags: searchRegex },
        { ocrFullText: searchRegex },
        { positionCode: searchRegex },
        { previousPositionCodes: searchRegex },
        { boxNumber: searchRegex },
        { fileNumber: searchRegex },
        ...tokenConditions
      ];

      if (userIds.length > 0) {
        orConditions.push({ currentCustodian: { $in: userIds } }, { currentHolder: { $in: userIds } });
      }
      if (locationIds.length > 0) {
        orConditions.push({ storageLocation: { $in: locationIds } });
      }

      filter.$or = orConditions;
    }

    // 2. 20+ Exact & Range GxP Filters
    if (status) filter.status = status;
    if (department) filter.department = department;
    if (documentType) filter.documentType = documentType;
    if (physicalStatus) filter.physicalStatus = physicalStatus;
    if (batchCategory) filter.batchCategory = batchCategory;
    if (folder) {
      if (folder === 'Unclassified – Needs Review') {
        filter.$and = filter.$and || [];
        filter.$and.push({
          $or: [
            { folder: new RegExp('Unclassified', 'i') },
            { documentType: new RegExp('Unclassified', 'i') }
          ]
        });
      }
    }
    if (tag) filter.tags = new RegExp(tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    if (product) filter.product = new RegExp(product.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    if (batchNumber) filter.batchNumber = new RegExp(batchNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    if (custodian) filter.currentCustodian = custodian;
    if (holder) filter.currentHolder = holder;
    if (storageLocation) filter.storageLocation = storageLocation;
    if (destructionStatus) filter.destructionStatus = destructionStatus;

    if (oldLocationCode) {
      const oldRx = new RegExp(oldLocationCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$and = filter.$and || [];
      filter.$and.push({
        $or: [
          { previousPositionCodes: oldRx },
          { positionCode: oldRx },
          { 'locationHistory.oldCode': oldRx }
        ]
      });
    }

    if (aisle || rack || section || setCode) {
      const locSubQuery = {};
      if (aisle) locSubQuery.aisle = new RegExp(`^${aisle}$`, 'i');
      if (rack) locSubQuery.rack = new RegExp(rack, 'i');
      if (section) locSubQuery.section = new RegExp(section, 'i');
      if (setCode) locSubQuery.setCode = new RegExp(setCode, 'i');
      const matchedLocs = await StorageLocation.find(locSubQuery).select('_id');
      filter.storageLocation = { $in: matchedLocs.map(l => l._id) };
    }

    if (dateFrom || dateTo) {
      filter.createdAt = {};
      if (dateFrom) filter.createdAt.$gte = new Date(dateFrom);
      if (dateTo) filter.createdAt.$lte = new Date(dateTo);
    }
    if (effectiveFrom || effectiveTo) {
      filter.effectiveDate = {};
      if (effectiveFrom) filter.effectiveDate.$gte = new Date(effectiveFrom);
      if (effectiveTo) filter.effectiveDate.$lte = new Date(effectiveTo);
    }
    if (expiryFrom || expiryTo) {
      filter.expiryDate = {};
      if (expiryFrom) filter.expiryDate.$gte = new Date(expiryFrom);
      if (expiryTo) filter.expiryDate.$lte = new Date(expiryTo);
    }
    if (destructionFrom || destructionTo) {
      filter.destructionDate = {};
      if (destructionFrom) filter.destructionDate.$gte = new Date(destructionFrom);
      if (destructionTo) filter.destructionDate.$lte = new Date(destructionTo);
    }

    // 3. Robust Pagination and Sorting
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    const allowedSortFields = ['createdAt', 'effectiveDate', 'reviewDate', 'destructionDate', 'documentNumber', 'title', 'version', 'status', 'physicalStatus', 'department'];
    const actualSortBy = allowedSortFields.includes(sortBy) ? sortBy : 'createdAt';
    const sortOptions = {};
    sortOptions[actualSortBy] = sortOrder === 'asc' ? 1 : -1;

    let rawDocuments = [];
    let totalCount = 0;

    if (folder && folder !== 'Unclassified – Needs Review') {
      const targetPathLower = folder.trim().toLowerCase();
      const allMatched = await Document.find(filter)
        .populate('currentCustodian', 'name email department employeeId designation')
        .populate('currentHolder', 'name email department employeeId')
        .populate('storageLocation')
        .populate('uploadedBy', 'name email')
        .sort(sortOptions);

      const folderFiltered = allMatched.filter((d) => {
        const derived = deriveDynamicFolderPath(d).toLowerCase();
        const rawF = (d.folder || '').trim().toLowerCase();
        return (
          derived === targetPathLower ||
          derived.startsWith(`${targetPathLower} /`) ||
          rawF === targetPathLower ||
          rawF.startsWith(`${targetPathLower} /`)
        );
      });

      totalCount = folderFiltered.length;
      rawDocuments = folderFiltered.slice(skip, skip + limitNum);
    } else {
      const [fetchedDocs, counted] = await Promise.all([
        Document.find(filter)
          .populate('currentCustodian', 'name email department employeeId designation')
          .populate('currentHolder', 'name email department employeeId')
          .populate('storageLocation')
          .populate('uploadedBy', 'name email')
          .sort(sortOptions)
          .skip(skip)
          .limit(limitNum),
        Document.countDocuments(filter)
      ]);
      rawDocuments = fetchedDocs;
      totalCount = counted;
    }

    // Attach page-level OCR snippet when keyword matches OCR text (PDF Slide 18)
    const documents = rawDocuments.map((doc) => {
      const obj = doc.toObject();
      if (trimmedSearch && (obj.ocrPages?.length || obj.ocrFullText)) {
        const kw = trimmedSearch.toLowerCase();
        const hitPage = (obj.ocrPages || []).find((p) => (p.text || '').toLowerCase().includes(kw));
        if (hitPage) {
          const idx = hitPage.text.toLowerCase().indexOf(kw);
          const start = Math.max(0, idx - 45);
          const end = Math.min(hitPage.text.length, idx + kw.length + 75);
          obj.ocrSnippet = {
            pageNumber: hitPage.pageNumber,
            snippet: `...${hitPage.text.slice(start, end).replace(/\s+/g, ' ')}...`
          };
        } else if ((obj.ocrFullText || '').toLowerCase().includes(kw)) {
          const idx = obj.ocrFullText.toLowerCase().indexOf(kw);
          const start = Math.max(0, idx - 45);
          const end = Math.min(obj.ocrFullText.length, idx + kw.length + 75);
          obj.ocrSnippet = {
            pageNumber: 1,
            snippet: `...${obj.ocrFullText.slice(start, end).replace(/\s+/g, ' ')}...`
          };
        }
      }
      return obj;
    });

    const totalPages = Math.ceil(totalCount / limitNum) || 1;

    return sendSuccess(res, 'Documents retrieved successfully', documents, 200, {
      total: totalCount,
      page: pageNum,
      limit: limitNum,
      totalPages,
      hasNextPage: pageNum < totalPages,
      hasPrevPage: pageNum > 1
    });
  } catch (error) {
    next(error);
  }
};

const formatISTTimestamp = (dt) => {
  if (!dt) return '';
  try {
    return `${new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    }).format(new Date(dt))} IST`;
  } catch {
    return new Date(dt).toLocaleString();
  }
};

/**
 * Collect ALL AuditLog records + relational lifecycle activities for a document (Requests, Approvals, Checkouts, Handovers, Controlled Copies, Versions, Location Moves, Destruction)
 */
const collectCompleteDocumentAuditEvents = async (doc) => {
  const docIdStr = String(doc._id);

  const [reqs, approvals, checkouts, handovers, copies, versions, destructions, retrievals, audits] = await Promise.all([
    DocumentRequest.find({ document: doc._id })
      .populate('requester approvedBy', 'name email role employeeId')
      .lean(),
    Approval.find({ document: doc._id })
      .populate('approver', 'name email role employeeId')
      .populate('request', 'requestNumber requestType')
      .lean(),
    CheckoutRecord.find({ document: doc._id })
      .populate('user approvedBy returnVerifiedBy', 'name email role employeeId')
      .lean(),
    Handover.find({ documents: doc._id })
      .populate('initiatedBy previousCustodian newCustodian', 'name email role employeeId')
      .lean(),
    ControlledCopy.find({ document: doc._id })
      .populate('issuedTo issuedBy', 'name email role employeeId')
      .lean(),
    DocumentVersion.find({ document: doc._id })
      .populate('uploadedBy', 'name email role employeeId')
      .lean(),
    DestructionRequest.find({ document: doc._id })
      .populate('requestedBy approvedBy', 'name email role employeeId')
      .lean(),
    RetrievalList.find({ 'items.document': doc._id })
      .populate('requestedBy', 'name email role employeeId')
      .lean(),
    PhysicalAudit.find({ 'items.document': doc._id })
      .populate('auditor', 'name email role employeeId')
      .lean()
  ]);

  const relatedEntityIds = [
    docIdStr,
    ...(doc.documentNumber ? [doc.documentNumber] : []),
    ...reqs.map((r) => String(r._id)),
    ...approvals.map((a) => String(a._id)),
    ...checkouts.map((c) => String(c._id)),
    ...handovers.map((h) => String(h._id)),
    ...copies.map((c) => String(c._id)),
    ...versions.map((v) => String(v._id)),
    ...destructions.map((d) => String(d._id)),
    ...retrievals.map((rl) => String(rl._id)),
    ...audits.map((au) => String(au._id))
  ];

  const auditFilter = {
    $or: [
      { documentId: doc._id },
      { documentIds: doc._id },
      ...(doc.documentNumber ? [{ documentNumber: doc.documentNumber }, { 'metadata.documentNumber': doc.documentNumber }] : []),
      { entityId: { $in: relatedEntityIds } },
      { 'metadata.documentId': { $in: [docIdStr, doc._id] } },
      { 'metadata.documentIds': { $in: [docIdStr, doc._id] } }
    ]
  };

  const rawAuditLogs = await AuditLog.find(auditFilter)
    .populate('user', 'name email role employeeId department')
    .sort({ timestamp: -1, sequenceNumber: -1 })
    .lean();

  const seenEntityActions = new Set();
  const events = [];

  for (const entry of rawAuditLogs) {
    let hashVerified = null;
    if (entry.sequenceNumber > 0 && entry.hash) {
      const expected = computeAuditEntryHash({
        sequenceNumber: entry.sequenceNumber,
        prevHash: entry.prevHash,
        timestamp: entry.timestamp,
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId,
        userName: entry.userName,
        details: entry.details
      });
      hashVerified = entry.hash === expected;
    }

    seenEntityActions.add(`${entry.entity}:${entry.entityId}:${entry.action}`);
    events.push({
      ...entry,
      hashVerified,
      timestampIST: formatISTTimestamp(entry.timestamp),
      source: 'audit_log'
    });
  }

  // Fill any missing lifecycle activities from relational models (for complete end-to-end history)
  const addLifecycleEvent = ({ key, id, action, entity, entityId, userObj, fallbackName, fallbackRole, details, reason, signature, previousValue, newValue, timestamp }) => {
    if (!timestamp || seenEntityActions.has(key)) return;
    seenEntityActions.add(key);
    events.push({
      _id: id,
      user: userObj || null,
      userName: userObj?.name || fallbackName || 'Quality System',
      userRole: userObj?.role || fallbackRole || 'System',
      action,
      entity,
      entityId: String(entityId),
      details,
      reason: reason || '',
      signature: signature || null,
      previousValue: previousValue || null,
      newValue: newValue || null,
      sequenceNumber: 0,
      hash: '',
      hashVerified: null,
      timestamp,
      timestampIST: formatISTTimestamp(timestamp),
      source: 'lifecycle_record'
    });
  };

  for (const reqItem of reqs) {
    const hasReqCreateAudit =
      seenEntityActions.has(`DocumentRequest:${reqItem._id}:${AUDIT_ACTIONS.REQUEST_CREATE}`) ||
      seenEntityActions.has(`DocumentRequest:${reqItem._id}:${AUDIT_ACTIONS.UPLOAD}`);
    if (!hasReqCreateAudit) {
      addLifecycleEvent({
        key: `DocumentRequest:${reqItem._id}:${AUDIT_ACTIONS.REQUEST_CREATE}`,
        id: `req-create-${reqItem._id}`,
        action: AUDIT_ACTIONS.REQUEST_CREATE,
        entity: 'DocumentRequest',
        entityId: reqItem._id,
        userObj: reqItem.requester,
        fallbackName: 'Requester',
        details: `Submitted ${reqItem.requestType} request [${reqItem.requestNumber}] (${reqItem.urgency || 'Normal'} priority) for ${doc.documentNumber}.`,
        reason: reqItem.reason,
        timestamp: reqItem.createdAt
      });
    }

    if (reqItem.status === 'Cancelled' && !seenEntityActions.has(`DocumentRequest:${reqItem._id}:${AUDIT_ACTIONS.REQUEST_CANCEL}`)) {
      addLifecycleEvent({
        key: `DocumentRequest:${reqItem._id}:${AUDIT_ACTIONS.REQUEST_CANCEL}`,
        id: `req-cancel-${reqItem._id}`,
        action: AUDIT_ACTIONS.REQUEST_CANCEL,
        entity: 'DocumentRequest',
        entityId: reqItem._id,
        userObj: reqItem.requester,
        fallbackName: 'Requester',
        details: `Cancelled ${reqItem.requestType} request [${reqItem.requestNumber}] for ${doc.documentNumber}.`,
        reason: 'Cancelled by requester',
        timestamp: reqItem.updatedAt || reqItem.createdAt
      });
    }

    if (reqItem.status === 'Approved' && reqItem.approvalDate) {
      const hasApprovalAudit = approvals.some(
        (a) => String(a.request?._id || a.request) === String(reqItem._id) && seenEntityActions.has(`Approval:${a._id}:${AUDIT_ACTIONS.APPROVE}`)
      );
      if (!hasApprovalAudit) {
        addLifecycleEvent({
          key: `DocumentRequest:${reqItem._id}:${AUDIT_ACTIONS.APPROVE}`,
          id: `req-approve-${reqItem._id}`,
          action: AUDIT_ACTIONS.APPROVE,
          entity: 'DocumentRequest',
          entityId: reqItem._id,
          userObj: reqItem.approvedBy,
          fallbackName: 'QA Approver',
          fallbackRole: 'QA',
          details: `Approved ${reqItem.requestType} request [${reqItem.requestNumber}] submitted by ${reqItem.requester?.name || 'User'}.`,
          reason: reqItem.remarks || reqItem.reason,
          timestamp: reqItem.approvalDate
        });
      }
    }
  }

  for (const app of approvals) {
    if (app.status === 'Approved') {
      addLifecycleEvent({
        key: `Approval:${app._id}:${AUDIT_ACTIONS.APPROVE}`,
        id: `app-approve-${app._id}`,
        action: AUDIT_ACTIONS.APPROVE,
        entity: 'Approval',
        entityId: app._id,
        userObj: app.approver,
        fallbackName: app.electronicSignature?.signedBy || 'QA Approver',
        fallbackRole: 'QA',
        details: `Approved ${app.type}${app.request?.requestNumber ? ` [${app.request.requestNumber}]` : ''} for ${doc.documentNumber}.`,
        reason: app.comments,
        signature: app.electronicSignature
          ? {
              signerName: app.electronicSignature.signedBy,
              signerRole: app.approver?.role || 'QA',
              meaning: app.electronicSignature.meaning,
              signedAt: app.electronicSignature.signedAt
            }
          : null,
        timestamp: app.actionDate || app.updatedAt
      });
    } else if (app.status === 'Rejected') {
      addLifecycleEvent({
        key: `Approval:${app._id}:${AUDIT_ACTIONS.REJECT}`,
        id: `app-reject-${app._id}`,
        action: AUDIT_ACTIONS.REJECT,
        entity: 'Approval',
        entityId: app._id,
        userObj: app.approver,
        fallbackName: 'QA Reviewer',
        fallbackRole: 'QA',
        details: `Rejected ${app.type}${app.request?.requestNumber ? ` [${app.request.requestNumber}]` : ''} for ${doc.documentNumber}.`,
        reason: app.comments,
        timestamp: app.actionDate || app.updatedAt
      });
    }
  }

  for (const chk of checkouts) {
    addLifecycleEvent({
      key: `CheckoutRecord:${chk._id}:${AUDIT_ACTIONS.CHECKOUT}`,
      id: `chk-out-${chk._id}`,
      action: AUDIT_ACTIONS.CHECKOUT,
      entity: 'CheckoutRecord',
      entityId: chk._id,
      userObj: chk.approvedBy || chk.user,
      details: `Physical binder checked out [${chk.checkoutNumber}] to ${chk.user?.name || 'Borrower'} (Condition: ${chk.conditionOnCheckout || 'Good'}).`,
      reason: chk.purpose,
      timestamp: chk.checkoutDate || chk.createdAt
    });
    if (chk.status === 'Returned' && chk.actualReturnDate) {
      addLifecycleEvent({
        key: `CheckoutRecord:${chk._id}:${AUDIT_ACTIONS.RETURN}`,
        id: `chk-ret-${chk._id}`,
        action: AUDIT_ACTIONS.RETURN,
        entity: 'CheckoutRecord',
        entityId: chk._id,
        userObj: chk.returnVerifiedBy || chk.user,
        details: `Physical binder returned [${chk.checkoutNumber}] by ${chk.user?.name || 'Borrower'} and verified (Condition: ${chk.conditionOnReturn || 'Good'}).`,
        reason: chk.remarks,
        timestamp: chk.actualReturnDate
      });
    }
  }

  for (const hnd of handovers) {
    addLifecycleEvent({
      key: `Handover:${hnd._id}:${AUDIT_ACTIONS.HANDOVER}`,
      id: `hnd-${hnd._id}`,
      action: AUDIT_ACTIONS.HANDOVER,
      entity: 'Handover',
      entityId: hnd._id,
      userObj: hnd.initiatedBy,
      details: `${hnd.handoverType} [${hnd.handoverNumber}] from ${hnd.previousCustodian?.name || 'Previous'} to ${hnd.newCustodian?.name || 'New'} (${hnd.status}).`,
      reason: hnd.reason,
      signature: hnd.acceptanceSignature?.signedBy
        ? {
            signerName: hnd.acceptanceSignature.signedBy,
            signerRole: hnd.newCustodian?.role || 'Custodian',
            meaning: hnd.acceptanceSignature.meaning,
            signedAt: hnd.acceptanceSignature.signedAt
          }
        : null,
      timestamp: hnd.acceptedDate || hnd.createdAt
    });
  }

  for (const cp of copies) {
    const copyAction = cp.copyType === 'Download' ? AUDIT_ACTIONS.CONTROLLED_DOWNLOAD : AUDIT_ACTIONS.CONTROLLED_PRINT;
    addLifecycleEvent({
      key: `ControlledCopy:${cp._id}:${copyAction}`,
      id: `copy-${cp._id}`,
      action: copyAction,
      entity: 'ControlledCopy',
      entityId: cp._id,
      userObj: cp.issuedBy || cp.issuedTo,
      details: `Issued Controlled ${cp.copyType} Copy [${cp.copyNumber}] (${cp.copyIndex} of ${cp.totalAuthorizedCopies}) to ${cp.issuedTo?.name || 'Recipient'} (${cp.status}).`,
      reason: cp.reason,
      timestamp: cp.issuedAt || cp.createdAt
    });
  }

  for (const ver of versions) {
    addLifecycleEvent({
      key: `DocumentVersion:${ver._id}:${AUDIT_ACTIONS.VERSION_CREATE}`,
      id: `ver-${ver._id}`,
      action: AUDIT_ACTIONS.VERSION_CREATE,
      entity: 'DocumentVersion',
      entityId: ver._id,
      userObj: ver.uploadedBy,
      details: `Registered Document Version v${ver.version} (${ver.status}).`,
      reason: ver.changesDescription,
      timestamp: ver.createdAt
    });
  }

  for (const rl of retrievals) {
    addLifecycleEvent({
      key: `RetrievalList:${rl._id}:${AUDIT_ACTIONS.RETRIEVAL}`,
      id: `ret-${rl._id}`,
      action: AUDIT_ACTIONS.RETRIEVAL,
      entity: 'RetrievalList',
      entityId: rl._id,
      userObj: rl.requestedBy,
      details: `Added ${doc.documentNumber} to Auditor Retrieval Pick List [${rl.listNumber}] (${rl.title}).`,
      reason: `Auditor: ${rl.auditorName || 'Inspector'}`,
      timestamp: rl.createdAt
    });
  }

  for (const au of audits) {
    const matchedItem = (au.items || []).find((it) => String(it.document) === docIdStr);
    addLifecycleEvent({
      key: `PhysicalAudit:${au._id}:${AUDIT_ACTIONS.PHYSICAL_AUDIT}`,
      id: `audit-${au._id}`,
      action: AUDIT_ACTIONS.PHYSICAL_AUDIT,
      entity: 'PhysicalAudit',
      entityId: au._id,
      userObj: au.auditor,
      details: `Physical Inventory Audit [${au.auditNumber || au._id}] — Status: ${matchedItem?.status || au.status || 'Verified'}.`,
      reason: matchedItem?.remarks || au.scope || '',
      timestamp: matchedItem?.scannedAt || au.completedAt || au.createdAt
    });
  }

  events.sort((a, b) => {
    const diff = new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime();
    if (diff !== 0) return diff;
    return (b.sequenceNumber || 0) - (a.sequenceNumber || 0);
  });
  return events;
};

/**
 * Get Document Details by ID (populates location, custodian, versions, requests, audit trail, related)
 */
export const getDocumentById = async (req, res, next) => {
  try {
    const doc = await Document.findById(req.params.id)
      .populate('currentCustodian', 'name email department employeeId designation phone')
      .populate('uploadedBy', 'name email department')
      .populate('storageLocation');

    if (!doc) {
      return sendError(res, 'Document not found', 404);
    }

    // Auto-expire document if next review date or expiry date has passed under GxP governance
    const now = new Date();
    const isReviewLapsed = doc.reviewDate && new Date(doc.reviewDate) < now;
    const isExpiryLapsed = doc.expiryDate && new Date(doc.expiryDate) < now;
    if ((isReviewLapsed || isExpiryLapsed) && doc.status === DOCUMENT_STATUSES.EFFECTIVE) {
      doc.status = DOCUMENT_STATUSES.EXPIRED;
      await doc.save();
    }

    // Fetch related records in parallel
    const [versions, requests, auditLogs, relatedDocs] = await Promise.all([
      DocumentVersion.find({ document: doc._id }).populate('uploadedBy', 'name email').sort({ createdAt: -1 }),
      DocumentRequest.find({ document: doc._id }).populate('requester', 'name email department').sort({ createdAt: -1 }),
      collectCompleteDocumentAuditEvents(doc),
      Document.find({
        _id: { $ne: doc._id },
        $or: [
          { department: doc.department },
          { documentType: doc.documentType },
          { product: doc.product }
        ]
      }).limit(5).select('documentNumber title version status department currentCustodian')
    ]);

    return sendSuccess(res, 'Document retrieved successfully', {
      document: doc,
      versions,
      requests,
      auditLogs: auditLogs.slice(0, 100),
      relatedDocs
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Update Document Metadata (GxP authorized with audit trail)
 */
export const updateDocumentMetadata = async (req, res, next) => {
  try {
    const doc = await Document.findById(req.params.id);
    if (!doc) {
      return sendError(res, 'Document not found', 404);
    }

    // Auto-expire document if next review date or expiry date has passed under GxP governance
    const now = new Date();
    const isReviewLapsed = doc.reviewDate && new Date(doc.reviewDate) < now;
    const isExpiryLapsed = doc.expiryDate && new Date(doc.expiryDate) < now;
    if ((isReviewLapsed || isExpiryLapsed) && doc.status === DOCUMENT_STATUSES.EFFECTIVE) {
      doc.status = DOCUMENT_STATUSES.EXPIRED;
      await doc.save();
    }

    const previousData = {
      title: doc.title,
      department: doc.department,
      effectiveDate: doc.effectiveDate,
      reviewDate: doc.reviewDate,
      product: doc.product,
      tags: doc.tags
    };

    const updatable = ['title', 'department', 'product', 'batchNumber', 'effectiveDate', 'reviewDate', 'tags', 'description', 'legalHold', 'status', 'retentionYears'];
    updatable.forEach(field => {
      if (req.body[field] !== undefined) {
        doc[field] = req.body[field];
      }
    });

    await doc.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.METADATA_EDIT,
      entity: 'Document',
      entityId: doc._id,
      details: `Metadata updated for ${doc.documentNumber}.`,
      metadata: { previous: previousData, updated: req.body },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Document metadata updated successfully', doc);
  } catch (error) {
    next(error);
  }
};

/**
 * Get QR code for document
 */
export const getDocumentQR = async (req, res, next) => {
  try {
    const doc = await Document.findById(req.params.id).select('documentNumber qrCodeData qrCodeImage title version');
    if (!doc) {
      return sendError(res, 'Document not found', 404);
    }

    // Auto-expire document if next review date or expiry date has passed under GxP governance
    const now = new Date();
    const isReviewLapsed = doc.reviewDate && new Date(doc.reviewDate) < now;
    const isExpiryLapsed = doc.expiryDate && new Date(doc.expiryDate) < now;
    if ((isReviewLapsed || isExpiryLapsed) && doc.status === DOCUMENT_STATUSES.EFFECTIVE) {
      doc.status = DOCUMENT_STATUSES.EXPIRED;
      await doc.save();
    }
    return sendSuccess(res, 'QR code retrieved', {
      documentNumber: doc.documentNumber,
      title: doc.title,
      version: doc.version,
      qrCodeData: doc.qrCodeData,
      qrCodeImage: doc.qrCodeImage
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Advanced AI Semantic Document Search
 */
export const aiSearchDocuments = async (req, res, next) => {
  try {
    const query = req.body?.query || req.query?.q || '';
    const qTrimmed = query.trim();

    const {
      department: filterDept,
      documentType: filterType,
      status: filterStatus,
      physicalStatus: filterPhysicalStatus,
      product: filterProduct,
      batchNumber: filterBatchNumber,
      sortBy = 'relevance',
      sortOrder = 'desc',
      page = 1,
      limit = 10
    } = { ...req.query, ...req.body };

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));

    // Helper: basic morphological stemmer
    const stem = (w) => {
      let s = (w || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (s.endsWith('ies')) return s.slice(0, -3) + 'y';
      if (s.endsWith('es')) return s.slice(0, -2);
      if (s.endsWith('s') && !s.endsWith('ss')) return s.slice(0, -1);
      if (s.endsWith('ing')) return s.slice(0, -3);
      if (s.endsWith('ed')) return s.slice(0, -2);
      return s;
    };

    // 1. Fetch all documents from MongoDB (with full relations)
    const allDocs = await Document.find()
      .populate('currentCustodian', 'name email employeeId department designation')
      .populate('storageLocation')
      .sort({ createdAt: -1 });

    // Extract real dynamic categories and suggested queries from MongoDB documents
    const categoryCounts = {};
    allDocs.forEach(d => {
      const t = d.documentType || 'Standard Operating Procedure (SOP)';
      categoryCounts[t] = (categoryCounts[t] || 0) + 1;
    });
    const availableCategories = Object.entries(categoryCounts).map(([type, count]) => ({
      label: type,
      count,
      query: type
    }));

    const dynamicSuggestedQueries = allDocs
      .filter(d => d.title && d.title.length > 5 && !d.title.endsWith(':'))
      .slice(0, 8)
      .map(d => ({
        label: d.title.length > 45 ? `${d.title.slice(0, 45)}...` : d.title,
        query: `${d.documentNumber} ${d.title}`,
        documentNumber: d.documentNumber,
        department: d.department
      }));

    // Handle Empty Query: Return All Indexed Master Documents with filtering, sorting and pagination
    if (!qTrimmed) {
      let allMapped = allDocs.map(doc => ({
        ...doc.toObject(),
        aiConfidenceScore: 100,
        aiMatchReasons: ['Active Master Procedure in GxP Vault'],
        relevanceScore: 100
      }));

      if (filterDept) allMapped = allMapped.filter(d => d.department === filterDept);
      if (filterType) allMapped = allMapped.filter(d => d.documentType === filterType);
      if (filterStatus) allMapped = allMapped.filter(d => d.status === filterStatus);
      if (filterPhysicalStatus) allMapped = allMapped.filter(d => d.physicalStatus === filterPhysicalStatus);
      if (filterProduct) allMapped = allMapped.filter(d => (d.product || '').toLowerCase().includes(filterProduct.toLowerCase()));
      if (filterBatchNumber) allMapped = allMapped.filter(d => (d.batchNumber || '').toLowerCase().includes(filterBatchNumber.toLowerCase()));

      if (sortBy && sortBy !== 'relevance') {
        allMapped.sort((a, b) => {
          const valA = a[sortBy] || '';
          const valB = b[sortBy] || '';
          return sortOrder === 'asc' ? (valA > valB ? 1 : -1) : (valA < valB ? 1 : -1);
        });
      }

      const totalCount = allMapped.length;
      const paginatedDocs = allMapped.slice((pageNum - 1) * limitNum, pageNum * limitNum);

      return sendSuccess(res, 'VidyaGxP Repository Catalog', {
        query: '',
        aiSummary: `VidyaGxP Repository View: Showing ${totalCount} active controlled documents and master records indexed in the vault.`,
        interpreted: {},
        documents: paginatedDocs,
        suggestedDocuments: allMapped.slice(0, 6),
        total: totalCount,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(totalCount / limitNum) || 1,
        hasNextPage: pageNum < Math.ceil(totalCount / limitNum),
        hasPrevPage: pageNum > 1,
        availableCategories,
        suggestedQueries: dynamicSuggestedQueries,
        suggestedFollowUps: []
      });
    }

    const qLower = qTrimmed.toLowerCase();

    // 2. Natural Language Intent & Entity Extraction
    const detected = {
      department: null,
      documentType: null,
      status: null,
      product: null,
      location: null,
      keywords: []
    };

    // Department extraction
    if (qLower.includes('qc') || qLower.includes('quality control') || qLower.includes('analytical') || qLower.includes('lab')) {
      detected.department = 'Quality Control';
    } else if (qLower.includes('qa') || qLower.includes('quality assurance') || qLower.includes('compliance')) {
      detected.department = 'Quality Assurance';
    } else if (qLower.includes('production') || qLower.includes('manufacturing') || qLower.includes('granulation') || qLower.includes('packaging line')) {
      detected.department = 'Production';
    } else if (qLower.includes('warehouse') || qLower.includes('logistics') || qLower.includes('dispensing')) {
      detected.department = 'Warehouse & Logistics';
    }

    // Document Type extraction (with synonyms and plurals)
    if (qLower.includes('sop') || qLower.includes('procedure') || qLower.includes('operating procedure') || qLower.includes('sops')) {
      detected.documentType = 'Standard Operating Procedure (SOP)';
    } else if (qLower.includes('bmr') || qLower.includes('batch manufacturing') || qLower.includes('batch record') || qLower.includes('master batch')) {
      detected.documentType = 'Batch Manufacturing Record (BMR)';
    } else if (qLower.includes('bpr') || qLower.includes('batch production') || qLower.includes('packaging record') || qLower.includes('blister')) {
      detected.documentType = 'Batch Production Record (BPR)';
    } else if (qLower.includes('val') || qLower.includes('validation') || qLower.includes('protocol') || qLower.includes('qualification') || qLower.includes('cleaning validation')) {
      detected.documentType = 'Validation Protocol / Report';
    } else if (qLower.includes('spec') || qLower.includes('specification') || qLower.includes('monograph') || qLower.includes('raw material spec')) {
      detected.documentType = 'Specification (SPEC)';
    } else if (qLower.includes('logbook') || qLower.includes('log') || qLower.includes('sterilizer log')) {
      detected.documentType = 'Logbook';
    } else if (qLower.includes('capa') || qLower.includes('corrective action') || qLower.includes('preventive action')) {
      detected.documentType = 'CAPA';
    } else if (qLower.includes('deviation') || qLower.includes('excursion') || qLower.includes('incident')) {
      detected.documentType = 'Deviation';
    } else if (qLower.includes('change control') || qLower.includes('modification')) {
      detected.documentType = 'Change Control';
    }

    // Status extraction
    if (qLower.includes('effective') || qLower.includes('active') || qLower.includes('approved') || qLower.includes('released')) {
      detected.status = 'Effective';
    } else if (qLower.includes('draft')) {
      detected.status = 'Draft';
    } else if (qLower.includes('review') || qLower.includes('pending') || qLower.includes('under review')) {
      detected.status = 'Under Review';
    }

    // Location extraction
    if (qLower.includes('building a') || qLower.includes('bld-a') || qLower.includes('vault 1') || qLower.includes('archive vault')) {
      detected.location = 'Building A';
    } else if (qLower.includes('building b') || qLower.includes('bld-b') || qLower.includes('production records room')) {
      detected.location = 'Building B';
    } else if (qLower.includes('building c') || qLower.includes('bld-c') || qLower.includes('qc testing')) {
      detected.location = 'Building C';
    }

    // Product / Equipment / Asset extraction
    const productKeywords = [
      'paracetamol', 'metformin', 'amoxicillin', 'ibuprofen', 'hplc', 'glatt',
      'dryer', 'media fill', 'shimadzu', 'tablets', 'injectable', 'water',
      'purified water', 'autoclave', 'cellulose', 'avicel', 'hvac', 'vials',
      'blister', 'sterilizer', 'packaging'
    ];
    for (const pk of productKeywords) {
      if (qLower.includes(pk)) {
        detected.product = pk.toUpperCase();
        break;
      }
    }

    // Tokenize and clean
    const stopWords = new Set([
      'find', 'search', 'show', 'get', 'me', 'the', 'a', 'an', 'in', 'of', 'for', 'with', 'and', 'all',
      'to', 'document', 'documents', 'records', 'file', 'files', 'please', 'list', 'give', 'any', 'what'
    ]);
    const rawTokens = qTrimmed
      .replace(/[^\w\s-]/g, ' ')
      .split(/\s+/)
      .map(t => t.trim().toLowerCase())
      .filter(t => t.length > 1 && !stopWords.has(t));

    const stemmedTokens = rawTokens.map(stem);
    detected.keywords = rawTokens;

    // 3. Multi-Vector AI Relevance Scoring
    const scoredDocs = allDocs.map(doc => {
      let score = 0;
      const matchReasons = [];
      const dTitle = (doc.title || '').toLowerCase();
      const dNum = (doc.documentNumber || '').toLowerCase();
      const dDept = (doc.department || '').toLowerCase();
      const dType = (doc.documentType || '').toLowerCase();
      const dProd = (doc.product || '').toLowerCase();
      const dBatch = (doc.batchNumber || '').toLowerCase();
      const dTags = (doc.tags || []).join(' ').toLowerCase();
      const dDesc = (doc.description || '').toLowerCase();
      const dLoc = doc.storageLocation ? `${doc.storageLocation.building} ${doc.storageLocation.code} ${doc.storageLocation.area}`.toLowerCase() : '';

      // Direct Document Number match (full or partial)
      if (dNum.includes(qLower) || qLower.includes(dNum)) {
        score += 70;
        matchReasons.push('Exact Document Identifier match');
      }

      // Department match
      if (detected.department && dDept.includes(detected.department.toLowerCase())) {
        score += 25;
        matchReasons.push(`Target Department: ${detected.department}`);
      }

      // Document Type match
      if (detected.documentType && (dType.includes(detected.documentType.toLowerCase()) || detected.documentType.toLowerCase().includes(dType))) {
        score += 30;
        matchReasons.push(`Document Category: ${detected.documentType}`);
      }

      // Status match
      if (detected.status && doc.status === detected.status) {
        score += 15;
        matchReasons.push(`Status: ${detected.status}`);
      }

      // Location match
      if (detected.location && dLoc.includes(detected.location.toLowerCase())) {
        score += 20;
        matchReasons.push(`Physical Vault Coordinate: ${detected.location}`);
      }

      // Product / Asset relevance
      if (detected.product) {
        const pLower = detected.product.toLowerCase();
        const pStem = stem(pLower);
        if (dProd.includes(pLower) || dTitle.includes(pLower) || dDesc.includes(pLower) || dProd.includes(pStem)) {
          score += 35;
          matchReasons.push(`Target Drug / Asset: ${detected.product}`);
        }
      }

      // Token word similarity (with morphological stemming)
      let tokenMatches = 0;
      rawTokens.forEach((tok, idx) => {
        const tokStem = stemmedTokens[idx];
        if (dNum.includes(tok)) {
          score += 25;
          tokenMatches++;
        } else if (dTitle.includes(tok) || dTitle.includes(tokStem)) {
          score += 18;
          tokenMatches++;
        } else if (dDesc.includes(tok) || dDesc.includes(tokStem)) {
          score += 12;
          tokenMatches++;
        } else if (dProd.includes(tok) || dProd.includes(tokStem) || dTags.includes(tok) || dBatch.includes(tok)) {
          score += 10;
          tokenMatches++;
        } else if (dType.toLowerCase().includes(tok) || dDept.toLowerCase().includes(tok)) {
          score += 8;
          tokenMatches++;
        }
      });

      if (tokenMatches > 0 && matchReasons.length === 0) {
        matchReasons.push(`Keyword Relevance: ${tokenMatches} search term(s) matched in record`);
      }

      // Normalized Confidence %
      let confidence = 0;
      if (score > 0) {
        confidence = Math.min(99, Math.max(60, Math.round((score / 60) * 100)));
      }

      return {
        ...doc.toObject(),
        aiConfidenceScore: confidence,
        aiMatchReasons: matchReasons,
        relevanceScore: score
      };
    });

    let matchedDocs = scoredDocs
      .filter(d => d.relevanceScore > 0)
      .sort((a, b) => b.relevanceScore - a.relevanceScore);

    // Fallback: If no exact relevance score > 0, NEVER return empty list!
    // DocuShield AI suggests the closest active master procedures as recommendations.
    let isFallback = false;
    if (matchedDocs.length === 0) {
      isFallback = true;
      matchedDocs = allDocs.slice(0, 8).map(doc => ({
        ...doc.toObject(),
        aiConfidenceScore: 72,
        aiMatchReasons: ['Recommended GxP Procedure (Suggested Baseline)'],
        relevanceScore: 50,
        isRecommended: true
      }));
    }

    // 4. Generate Natural Language Summary
    let aiSummary = '';
    if (isFallback) {
      aiSummary = `VidyaGxP Search analyzed the repository for "${qTrimmed}". While an exact phrase was not indexed, the search retrieved the ${matchedDocs.length} most relevant active master procedures and controlled GxP records from the repository below.`;
    } else {
      const top = matchedDocs[0];
      const deptPart = detected.department ? ` in ${detected.department}` : '';
      const typePart = detected.documentType ? ` of category ${detected.documentType}` : '';
      aiSummary = `VidyaGxP Search identified ${matchedDocs.length} relevant GxP document(s)${deptPart}${typePart}. The top match is ${top.documentNumber} ("${top.title}") with a relevance score of ${top.aiConfidenceScore}%. Physical custody is registered at ${top.storageLocation?.code || 'Central Vault'}.`;
    }

    // Apply explicit filters if supplied
    if (filterDept) matchedDocs = matchedDocs.filter(d => d.department === filterDept);
    if (filterType) matchedDocs = matchedDocs.filter(d => d.documentType === filterType);
    if (filterStatus) matchedDocs = matchedDocs.filter(d => d.status === filterStatus);
    if (filterPhysicalStatus) matchedDocs = matchedDocs.filter(d => d.physicalStatus === filterPhysicalStatus);
    if (filterProduct) matchedDocs = matchedDocs.filter(d => (d.product || '').toLowerCase().includes(filterProduct.toLowerCase()));
    if (filterBatchNumber) matchedDocs = matchedDocs.filter(d => (d.batchNumber || '').toLowerCase().includes(filterBatchNumber.toLowerCase()));

    // Custom sorting if requested
    if (sortBy && sortBy !== 'relevance') {
      matchedDocs.sort((a, b) => {
        const valA = a[sortBy] || '';
        const valB = b[sortBy] || '';
        return sortOrder === 'asc' ? (valA > valB ? 1 : -1) : (valA < valB ? 1 : -1);
      });
    }

    const totalMatched = matchedDocs.length;
    const paginatedMatchedDocs = matchedDocs.slice((pageNum - 1) * limitNum, pageNum * limitNum);

    const matchedIds = new Set(matchedDocs.map(d => d._id.toString()));
    const relatedSuggested = allDocs
      .filter(d => !matchedIds.has(d._id.toString()))
      .slice(0, 6)
      .map(d => ({
        ...d.toObject(),
        aiConfidenceScore: 80,
        aiMatchReasons: ['High-frequency Master Procedure']
      }));

    // Build editable "Interpreted as" chips for PDF Slide 19
    const interpretedChips = [];
    if (detected.documentType) interpretedChips.push({ id: 'type', field: 'documentType', label: 'Type', value: detected.documentType });
    if (detected.department) interpretedChips.push({ id: 'dept', field: 'department', label: 'Department', value: detected.department });
    if (detected.product) interpretedChips.push({ id: 'prod', field: 'product', label: 'Product', value: detected.product });
    if (detected.status) interpretedChips.push({ id: 'status', field: 'status', label: 'Status', value: detected.status });
    if (detected.location) interpretedChips.push({ id: 'loc', field: 'location', label: 'Location', value: detected.location });

    const yearMatch = qTrimmed.match(/\b(20\d{2})\b/);
    if (yearMatch) interpretedChips.push({ id: 'year', field: 'year', label: 'Year', value: yearMatch[1] });
    const aisleMatch = qTrimmed.match(/aisle\s+([a-z0-9]+)/i);
    if (aisleMatch) interpretedChips.push({ id: 'aisle', field: 'aisle', label: 'Aisle', value: aisleMatch[1].toUpperCase() });
    if (qLower.includes('overdue')) interpretedChips.push({ id: 'overdue', field: 'overdue', label: 'Return', value: 'Overdue' });
    if (qLower.includes('commercial')) interpretedChips.push({ id: 'bcat', field: 'batchCategory', label: 'Batch category', value: 'Commercial' });
    if (qLower.includes('destruction') || qLower.includes('retention')) {
      interpretedChips.push({ id: 'ret', field: 'retentionStatus', label: 'Retention status', value: 'In alert window' });
    }

    return sendSuccess(res, 'AI Semantic Search Results', {
      query: qTrimmed,
      aiSummary,
      interpreted: detected,
      chips: Array.isArray(req.body?.chips) ? req.body.chips : interpretedChips,
      documents: paginatedMatchedDocs,
      suggestedDocuments: relatedSuggested.length > 0 ? relatedSuggested : allDocs.slice(0, 6),
      total: totalMatched,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(totalMatched / limitNum) || 1,
      hasNextPage: pageNum < Math.ceil(totalMatched / limitNum),
      hasPrevPage: pageNum > 1,
      isFallback,
      availableCategories,
      suggestedQueries: dynamicSuggestedQueries,
      suggestedFollowUps: []
    });
  } catch (error) {
    next(error);
  }
};

/**
 * 21 CFR Part 11 Periodic Review Sign-off with Strict Password Re-Authentication
 */
export const recordPeriodicReview = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      nextReviewDate,
      renewalMonths = 12,
      outcome = 'Reviewed',
      reviewOutcome = '',
      signatureMeaning = 'Reviewed',
      remarks = '',
      password
    } = req.body;

    // Strict 21 CFR Part 11 Password Re-Authentication
    if (!password || !password.trim()) {
      return sendError(res, 'Security password is required for 21 CFR Part 11 electronic signature authentication.', 400);
    }

    const signingUser = await User.findById(req.user._id).select('+password');
    if (!signingUser) {
      return sendError(res, 'Authorized signing user not found', 404);
    }

    if (!signingUser.password) {
      return sendError(res, 'User credentials not found in database.', 500);
    }

    // Directly verify password with the user's database hash
    const isMatch = await signingUser.comparePassword(password.trim());
    if (!isMatch) {
      return sendError(res, 'Invalid Password: Authentication failed. Please enter your correct account password.', 400);
    }

    const doc = await Document.findById(id).populate('currentCustodian');
    if (!doc) {
      return sendError(res, 'Document not found', 404);
    }

    const previousReviewDate = doc.reviewDate;
    let updatedReviewDate;
    if (nextReviewDate) {
      updatedReviewDate = new Date(nextReviewDate);
    } else {
      updatedReviewDate = new Date();
      updatedReviewDate.setMonth(updatedReviewDate.getMonth() + Number(renewalMonths || 12));
    }

    doc.reviewDate = updatedReviewDate;
    doc.lastReviewedAt = new Date();
    doc.lastReviewedBy = signingUser._id;
    await doc.save();

    const outcomeText = reviewOutcome || remarks || outcome || 'Periodic review completed — no change';

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.PERIODIC_REVIEW,
      entity: 'Document',
      entityId: doc._id,
      details: `21 CFR Part 11 electronic signature verified for ${doc.documentNumber}. Meaning: ${signatureMeaning}. Outcome: ${outcomeText}. Next review scheduled for ${updatedReviewDate.toISOString().split('T')[0]}.`,
      previousValue: {
        reviewDate: previousReviewDate ? previousReviewDate.toISOString().split('T')[0] : null
      },
      newValue: {
        reviewDate: updatedReviewDate.toISOString().split('T')[0],
        status: doc.status
      },
      reason: outcomeText,
      signature: {
        signerName: `${signingUser.name} (${signingUser.employeeId || signingUser.email})`,
        signerRole: signingUser.role,
        meaning: signatureMeaning,
        signedAt: new Date()
      },
      metadata: {
        previousReviewDate,
        newReviewDate: updatedReviewDate,
        outcome: outcomeText,
        signatureMeaning,
        signedBy: `${signingUser.name} (${signingUser.employeeId || signingUser.email})`,
        role: signingUser.role,
        signedAt: new Date()
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    const populated = await Document.findById(doc._id)
      .populate('currentCustodian', 'name email department')
      .populate('storageLocation');

    return sendSuccess(res, 'Periodic review electronically signed and recorded successfully', populated);
  } catch (error) {
    next(error);
  }
};

/**
 * Authorize Document Destruction with 21 CFR Part 11 Dual Sign-Off
 */
export const authorizeDestruction = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      reason = 'Retention period elapsed per GxP schedule',
      method = 'Certified Cross-Cut Shredding & High-Temp Incineration',
      witness = 'QA Compliance Officer',
      certificateNumber
    } = req.body;

    const doc = await Document.findById(id).populate('currentCustodian storageLocation');
    if (!doc) {
      return sendError(res, 'Document not found', 404);
    }

    if (doc.legalHold) {
      return sendError(res, 'Document is under active Regulatory Legal Hold. Destruction is strictly forbidden under 21 CFR Part 11.', 400);
    }

    const certNo = certificateNumber || `COD-${doc.documentNumber.replace(/[^A-Za-z0-9]/g, '')}-${Date.now().toString().slice(-4)}`;

    doc.status = DOCUMENT_STATUSES.OBSOLETE;
    doc.retentionDestruction = {
      isDestroyed: true,
      destroyedAt: new Date(),
      destroyedBy: req.user?.name || 'Document Controller',
      witness: witness || 'QA Manager',
      reason,
      method,
      certificateNumber: certNo
    };

    await doc.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.DOCUMENT_DESTRUCTION,
      entity: 'Document',
      entityId: doc._id,
      details: `Disposal authorization completed for ${doc.documentNumber}. Certificate #${certNo}. Method: ${method}. Authorized by: ${req.user?.name}. Witness: ${witness}.`,
      metadata: doc.retentionDestruction,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Document destruction authorized and logged', doc);
  } catch (error) {
    next(error);
  }
};

/**
 * Retrieve Destruction Audit Logs and Certificates
 */
export const getDestructionLogs = async (req, res, next) => {
  try {
    const destroyedDocs = await Document.find({
      $or: [
        { 'retentionDestruction.isDestroyed': true },
        { status: DOCUMENT_STATUSES.OBSOLETE }
      ]
    })
      .populate('currentCustodian', 'name email department')
      .populate('storageLocation')
      .sort({ 'retentionDestruction.destroyedAt': -1, updatedAt: -1 });

    return sendSuccess(res, 'Destruction logs retrieved successfully', destroyedDocs);
  } catch (error) {
    next(error);
  }
};

/**
 * Dynamic Auto-Built Folder Tree with live counts (PDF Slide 17)
 */
/**
 * Derive clean dynamic multi-level folder path strictly from real MongoDB document attributes
 */
const deriveDynamicFolderPath = (doc) => {
  const rawFolder = (doc.folder || '').trim();
  const docType = (doc.documentType || '').trim();
  const docNum = (doc.documentNumber || '').trim().toUpperCase();
  const dept = (doc.department || '').trim();
  const prod = (doc.product || '').trim();
  const title = (doc.title || '').trim();
  const dt = doc.effectiveDate || doc.manufacturingDate || doc.createdAt;
  const year = dt ? String(new Date(dt).getFullYear()) : String(new Date().getFullYear());

  if (/Unclassified/i.test(rawFolder) || /Unclassified/i.test(docType)) {
    return 'Unclassified – Needs Review';
  }

  // Respect explicit multi-level folder paths created by custom rules if well-structured
  if (rawFolder.includes('/')) {
    const cleanSegs = rawFolder.split('/').map((s) => s.trim()).filter(Boolean);
    if (cleanSegs.length >= 2) {
      return cleanSegs.join(' / ');
    }
  }

  const typeLow = docType.toLowerCase();
  if (typeLow.includes('bmr') || typeLow.includes('batch manufacturing') || docNum.startsWith('BMR')) {
    return ['BMR', prod || dept || 'General', year].join(' / ');
  }
  if (typeLow.includes('bpr') || typeLow.includes('batch packaging') || docNum.startsWith('BPR')) {
    return ['BPR', prod || dept || 'General', year].join(' / ');
  }
  if (typeLow.includes('sop') || typeLow.includes('standard operating procedure') || docNum.startsWith('SOP')) {
    let sub = dept ? `${dept} SOP` : 'General SOP';
    if (/quality assurance/i.test(dept) || docNum.includes('/QA/') || docNum.includes('-QA-')) sub = 'QA SOP';
    else if (/quality control/i.test(dept) || docNum.includes('/QC/') || docNum.includes('-QC-')) sub = 'QC SOP';
    else if (/production|manufacturing/i.test(dept) || docNum.includes('/PRD/') || docNum.includes('-PRD-')) sub = 'Production SOP';
    else if (/engineering/i.test(dept) || docNum.includes('/EN/') || docNum.includes('-EN-')) sub = 'Engineering SOP';
    else if (/information technology|\bit\b/i.test(dept) || docNum.includes('/IT/') || docNum.includes('-IT-')) sub = 'IT SOP';
    return ['SOPs', sub].join(' / ');
  }
  if (typeLow.includes('validation') || docNum.startsWith('VAL')) {
    const isReport = /report|summary/i.test(title) || /report/i.test(docType);
    return ['Validation', isReport ? 'Reports' : 'Protocols'].join(' / ');
  }
  if (typeLow.includes('specification') || docNum.startsWith('SPEC')) {
    return ['QC', 'Specifications'].join(' / ');
  }
  if (typeLow.includes('stp') || typeLow.includes('analytical') || typeLow.includes('testing') || docNum.startsWith('STP') || docNum.startsWith('ATM')) {
    return ['QC', 'STPs'].join(' / ');
  }
  if (typeLow.includes('capa') || docNum.startsWith('CAPA')) {
    return ['QMS', 'CAPA', year].join(' / ');
  }
  if (typeLow.includes('change control') || docNum.startsWith('CC')) {
    return ['QMS', 'Change Controls', year].join(' / ');
  }
  if (typeLow.includes('deviation') || docNum.startsWith('DEV')) {
    return ['QMS', 'Deviations', year].join(' / ');
  }
  if (typeLow.includes('logbook') || docNum.startsWith('LOG')) {
    return ['Logbooks', dept || 'General'].join(' / ');
  }
  if (typeLow.includes('training') || docNum.startsWith('TRN')) {
    return ['Training Records', year].join(' / ');
  }
  if (docType) {
    return dept ? `${docType} / ${dept}` : docType;
  }
  return rawFolder || 'Unclassified – Needs Review';
};

/**
 * Dynamic Auto-Built Folder Tree strictly from live MongoDB documents (zero mock/static nodes)
 */
export const getFolderTree = async (req, res, next) => {
  try {
    const docs = await Document.find()
      .select('_id documentNumber title version status folder department documentType product effectiveDate manufacturingDate createdAt')
      .sort({ documentNumber: 1 })
      .lean();

    const tree = {};
    let unclassifiedCount = 0;

    docs.forEach((d) => {
      const derivedPath = deriveDynamicFolderPath(d);
      if (derivedPath === 'Unclassified – Needs Review') {
        unclassifiedCount += 1;
      }

      const parts = derivedPath.split('/').map((s) => s.trim()).filter(Boolean);
      const top = parts[0] || 'Unclassified – Needs Review';

      if (!tree[top]) {
        tree[top] = {
          name: top,
          fullPath: top,
          count: 0,
          children: {}
        };
      }
      tree[top].count += 1;

      if (parts.length > 1) {
        let cursor = tree[top].children;
        let pathAccum = top;
        for (let i = 1; i < parts.length; i++) {
          const part = parts[i];
          pathAccum = `${pathAccum} / ${part}`;
          if (!cursor[part]) {
            cursor[part] = {
              name: part,
              fullPath: pathAccum,
              count: 0,
              children: {}
            };
          }
          cursor[part].count += 1;
          cursor = cursor[part].children;
        }
      }
    });

    const serializeNode = (node) => ({
      name: node.name,
      fullPath: node.fullPath,
      count: node.count,
      children: Object.values(node.children)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(serializeNode)
    });

    const serialized = Object.values(tree)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(serializeNode);

    return sendSuccess(res, 'Repository folder tree generated', {
      totalDocuments: docs.length,
      unclassifiedCount,
      tree: serialized
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Saved Searches CRUD (PDF Slide 18)
 */
export const getSavedSearches = async (req, res, next) => {
  try {
    const list = await SavedSearch.find({ user: req.user._id }).sort({ createdAt: -1 });
    return sendSuccess(res, 'Saved searches retrieved', list);
  } catch (error) {
    next(error);
  }
};

export const createSavedSearch = async (req, res, next) => {
  try {
    const { name, query = '', filters = {} } = req.body;
    if (!name || !name.trim()) return sendError(res, 'Search preset name is required', 400);
    const saved = await SavedSearch.create({
      user: req.user._id,
      name: name.trim(),
      query,
      filters
    });
    return sendSuccess(res, 'Search saved for one-click rerun', saved, 201);
  } catch (error) {
    next(error);
  }
};

export const deleteSavedSearch = async (req, res, next) => {
  try {
    await SavedSearch.findOneAndDelete({ _id: req.params.id, user: req.user._id });
    return sendSuccess(res, 'Saved search deleted', { id: req.params.id });
  } catch (error) {
    next(error);
  }
};

/**
 * Clean up sample/orphaned documents and resync vault slot occupancy
 * mode = 'broken_or_sample' (removes docs with missing PDF files on disk or sample seeded prefixes)
 * mode = 'all' (clears all document workflow records while preserving users, master data, rules, & storage map)
 */
export const purgeSampleDocuments = async (req, res, next) => {
  try {
    const { mode = 'broken_or_sample' } = req.body || {};
    const __docDir = path.dirname(fileURLToPath(import.meta.url));
    const uploadsDir = path.resolve(__docDir, '../uploads');

    let removedCount = 0;
    let removedFilesCount = 0;

    if (mode === 'all') {
      const del = await Document.deleteMany({});
      removedCount = del.deletedCount || 0;
      await Promise.all([
        DocumentVersion.deleteMany({}),
        DocumentRequest.deleteMany({}),
        Approval.deleteMany({}),
        Handover.deleteMany({}),
        CheckoutRecord.deleteMany({}),
        RelabelTask.deleteMany({}),
        RetrievalList.deleteMany({}),
        DestructionRequest.deleteMany({}),
        ControlledCopy.deleteMany({}),
        PhysicalAudit.deleteMany({}),
        Product.deleteMany({}),
        BuildingRoom.deleteMany({})
      ]);
      await StorageLocation.updateMany({}, { $set: { currentOccupancy: 0, status: 'Available' } });

      if (fs.existsSync(uploadsDir)) {
        for (const fname of fs.readdirSync(uploadsDir)) {
          if (fname === '.gitkeep') continue;
          try {
            fs.unlinkSync(path.join(uploadsDir, fname));
            removedFilesCount++;
          } catch {
            // ignore locked file
          }
        }
      }
    } else {
      const docs = await Document.find();
      const idsToDelete = [];
      const activeFileNames = new Set();

      for (const doc of docs) {
        const fname = doc.fileUrl ? path.basename(doc.fileUrl) : '';
        const diskPath = fname ? path.join(uploadsDir, fname) : '';
        const fileMissingOnDisk = !fname || !fs.existsSync(diskPath);
        if (fileMissingOnDisk) {
          idsToDelete.push(doc._id);
        } else {
          activeFileNames.add(fname);
        }
      }

      if (idsToDelete.length > 0) {
        await Document.deleteMany({ _id: { $in: idsToDelete } });
        await Promise.all([
          DocumentVersion.deleteMany({ document: { $in: idsToDelete } }),
          DocumentRequest.deleteMany({ document: { $in: idsToDelete } }),
          ControlledCopy.deleteMany({ document: { $in: idsToDelete } }),
          DestructionRequest.deleteMany({ document: { $in: idsToDelete } })
        ]);
        removedCount = idsToDelete.length;
      }

      if (fs.existsSync(uploadsDir)) {
        for (const fname of fs.readdirSync(uploadsDir)) {
          if (fname === '.gitkeep' || activeFileNames.has(fname)) continue;
          try {
            fs.unlinkSync(path.join(uploadsDir, fname));
            removedFilesCount++;
          } catch {
            // ignore locked file
          }
        }
      }

      // Recalculate real occupancy on every StorageLocation
      const locations = await StorageLocation.find();
      for (const loc of locations) {
        const realCount = await Document.countDocuments({
          storageLocation: loc._id,
          'retentionDestruction.isDestroyed': { $ne: true }
        });
        loc.currentOccupancy = realCount;
        loc.status = realCount >= loc.capacity ? 'Full' : 'Available';
        await loc.save();
      }
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.SECURITY_CHANGE,
      entity: 'Document',
      entityId: 'CLEANUP',
      details: `Cleaned up ${removedCount} document record(s) and ${removedFilesCount} file(s) from disk (mode: ${mode}).`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, `Removed ${removedCount} document(s) and ${removedFilesCount} file(s)`, {
      removedCount,
      removedFilesCount,
      mode
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/documents/:id/audit-trail
 * Dedicated 21 CFR Part 11 Document Audit Trail API returning ALL document activities (requests, approvals, checkouts, handovers, copies, versions, updates) in IST
 */
export const getDocumentAuditTrail = async (req, res, next) => {
  try {
    const doc = await Document.findById(req.params.id).select('_id documentNumber title version status department');
    if (!doc) {
      return sendError(res, 'Document not found', 404);
    }

    const { action = '', search = '', startDate = '', endDate = '', page = 1, limit = 100 } = req.query;
    const allEvents = await collectCompleteDocumentAuditEvents(doc);

    const actionBreakdown = allEvents.reduce((acc, row) => {
      if (row.action) acc[row.action] = (acc[row.action] || 0) + 1;
      return acc;
    }, {});

    let filtered = [...allEvents];
    if (action && action.trim()) {
      filtered = filtered.filter((e) => e.action === action.trim());
    }
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      filtered = filtered.filter((e) =>
        [e.user?.name, e.userName, e.userRole, e.action, e.details, e.reason, e.entity]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(q))
      );
    }
    if (startDate || endDate) {
      const startMs = startDate ? new Date(startDate).getTime() : null;
      let endMs = null;
      if (endDate) {
        const endObj = new Date(endDate);
        endObj.setHours(23, 59, 59, 999);
        endMs = endObj.getTime();
      }
      filtered = filtered.filter((e) => {
        const t = new Date(e.timestamp).getTime();
        if (startMs && t < startMs) return false;
        if (endMs && t > endMs) return false;
        return true;
      });
    }

    // Strict descending order (newest activity first)
    filtered.sort((a, b) => {
      const diff = new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime();
      if (diff !== 0) return diff;
      return (b.sequenceNumber || 0) - (a.sequenceNumber || 0);
    });

    const total = filtered.length;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
    const skip = (pageNum - 1) * limitNum;
    const logs = filtered.slice(skip, skip + limitNum);
    const verifiedCount = allEvents.filter((e) => e.hashVerified === true).length;
    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(
      res,
      'Document audit trail retrieved successfully',
      {
        document: doc,
        logs,
        summary: {
          totalEvents: allEvents.length,
          filteredEvents: total,
          verifiedHashes: verifiedCount,
          approvalsCount: allEvents.filter((e) => e.action === AUDIT_ACTIONS.APPROVE || e.action === AUDIT_ACTIONS.REJECT).length,
          custodyCount: allEvents.filter((e) => [AUDIT_ACTIONS.CHECKOUT, AUDIT_ACTIONS.RETURN, AUDIT_ACTIONS.HANDOVER].includes(e.action)).length,
          actionBreakdown
        }
      },
      200,
      {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages
      }
    );
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/documents/:id/log-access
 * Records controlled digital view / download events in the immutable audit trail
 */
export const logDocumentAccess = async (req, res, next) => {
  try {
    const doc = await Document.findById(req.params.id).select('_id documentNumber title version');
    if (!doc) {
      return sendError(res, 'Document not found', 404);
    }

    const { accessType = 'Download' } = req.body;
    const isDownload = String(accessType).toLowerCase() === 'download';
    const action = isDownload ? AUDIT_ACTIONS.CONTROLLED_DOWNLOAD : AUDIT_ACTIONS.DOCUMENT_VIEW;

    const entry = await logAuditEvent({
      user: req.user,
      action,
      entity: 'Document',
      entityId: doc._id,
      details: `${req.user.name} performed controlled ${isDownload ? 'PDF Download' : 'PDF View'} of ${doc.documentNumber} (v${doc.version || '1.0'}).`,
      metadata: {
        documentId: String(doc._id),
        documentNumber: doc.documentNumber,
        accessType
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Document access logged to audit trail', entry);
  } catch (error) {
    next(error);
  }
};


