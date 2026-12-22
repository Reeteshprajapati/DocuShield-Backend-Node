import ControlledCopy from '../models/ControlledCopy.js';
import RetentionRule from '../models/RetentionRule.js';
import DestructionRequest from '../models/DestructionRequest.js';
import Document from '../models/Document.js';
import DocumentVersion from '../models/DocumentVersion.js';
import DocumentRequest from '../models/DocumentRequest.js';
import Notification from '../models/Notification.js';
import User from '../models/User.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { logAuditEvent } from '../services/auditService.js';
import { AUDIT_ACTIONS, ROLES, PHYSICAL_STATUSES } from '../constants/index.js';
import { renumberSetAfterPermanentRemoval } from '../services/positionService.js';

const DEFAULT_RETENTION_RULES = [
  { documentType: 'Standard Operating Procedure (SOP)', batchCategory: 'All', retentionYears: 10, startBasis: 'superseded', alertWindowDays: 60, isPermanent: false, legalBasis: 'EU GMP Annex 11 / 21 CFR Part 211' },
  { documentType: 'Batch Manufacturing Record (BMR)', batchCategory: 'Commercial', retentionYears: 6, startBasis: 'expiry', alertWindowDays: 60, isPermanent: false, legalBasis: '1 Year Past Batch Expiry or 6 Years Post Mfg' },
  { documentType: 'Batch Manufacturing Record (BMR)', batchCategory: 'Validation', retentionYears: 99, startBasis: 'effective', alertWindowDays: 90, isPermanent: true, legalBasis: 'Permanent — Process Validation Lifecycle' },
  { documentType: 'Batch Manufacturing Record (BMR)', batchCategory: 'Exhibit', retentionYears: 99, startBasis: 'effective', alertWindowDays: 90, isPermanent: true, legalBasis: 'Permanent — ANDA/NDA Registration Reference' },
  { documentType: 'Batch Manufacturing Record (BMR)', batchCategory: 'Clinical', retentionYears: 15, startBasis: 'effective', alertWindowDays: 90, isPermanent: false, legalBasis: 'ICH E6 GCP — 15 Years' },
  { documentType: 'Batch Packaging Record (BPR)', batchCategory: 'All', retentionYears: 6, startBasis: 'expiry', alertWindowDays: 60, isPermanent: false, legalBasis: '21 CFR 211.180' },
  { documentType: 'Validation Protocol / Report', batchCategory: 'All', retentionYears: 99, startBasis: 'effective', alertWindowDays: 90, isPermanent: true, legalBasis: 'Permanent Lifecycle Validation Record' },
  { documentType: 'Specification (SPEC)', batchCategory: 'All', retentionYears: 10, startBasis: 'superseded', alertWindowDays: 60, isPermanent: false, legalBasis: 'GMP Quality Specification Archive' }
];

export const ensureRetentionRules = async () => {
  const count = await RetentionRule.countDocuments();
  if (count === 0) {
    await RetentionRule.insertMany(DEFAULT_RETENTION_RULES);
  }
};

export const computeDocDestructionDate = (doc, rule) => {
  if (!rule) return { isPermanent: false, destructionDate: null };
  if (rule.isPermanent) return { isPermanent: true, destructionDate: null };

  let baseDate = null;
  if (rule.startBasis === 'manufacturing') baseDate = doc.manufacturingDate || doc.effectiveDate || doc.createdAt;
  else if (rule.startBasis === 'expiry') baseDate = doc.expiryDate || doc.manufacturingDate || doc.createdAt;
  else if (rule.startBasis === 'superseded') baseDate = doc.status === 'Superseded' ? (doc.updatedAt || new Date()) : (doc.expiryDate || doc.effectiveDate || doc.createdAt);
  else if (rule.startBasis === 'upload') baseDate = doc.createdAt;
  else baseDate = doc.effectiveDate || doc.createdAt;

  if (!baseDate) return { isPermanent: false, destructionDate: null };
  const dest = new Date(baseDate);
  dest.setFullYear(dest.getFullYear() + (rule.retentionYears || 5));
  return { isPermanent: false, destructionDate: dest };
};

// ============================
// CONTROLLED COPY & WATERMARK
// ============================
export const getControlledCopies = async (req, res, next) => {
  try {
    const { documentId } = req.query;
    const filter = {};
    if (documentId) filter.document = documentId;
    const copies = await ControlledCopy.find(filter)
      .populate('document', 'documentNumber title version status')
      .populate('issuedTo', 'name email department role')
      .populate('issuedBy', 'name email role')
      .sort({ createdAt: -1 });
    return sendSuccess(res, 'Controlled copies fetched', copies);
  } catch (error) {
    next(error);
  }
};

export const issueControlledCopy = async (req, res, next) => {
  try {
    const { documentId, copyType = 'Print', requestId = null, reason = '' } = req.body;
    if (!documentId) return sendError(res, 'Document ID is required', 400);

    const doc = await Document.findById(documentId);
    if (!doc) return sendError(res, 'Document not found', 404);
    if (doc.retentionDestruction?.isDestroyed) {
      return sendError(res, 'Cannot issue controlled copy of a destroyed record', 400);
    }

    const isPrivileged = [ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER, ROLES.DOCUMENT_CONTROLLER].includes(req.user.role);

    let approvedReq = null;
    if (requestId) {
      approvedReq = await DocumentRequest.findOne({ _id: requestId, document: doc._id, status: 'Approved' });
    } else {
      approvedReq = await DocumentRequest.findOne({
        document: doc._id,
        requester: req.user._id,
        status: 'Approved',
        requestType: { $in: [copyType, 'Controlled-Copy', 'Print', 'Download'] }
      }).sort({ createdAt: -1 });
    }

    if (!approvedReq && !isPrivileged) {
      return sendError(res, `Approved ${copyType} request required before issuing a controlled copy.`, 403);
    }

    const activeCopiesCount = await ControlledCopy.countDocuments({
      document: doc._id,
      ...(approvedReq ? { request: approvedReq._id } : {}),
      status: 'Active'
    });
    const maxCopies = approvedReq?.copiesRequested || doc.physicalCopiesCount || 1;
    if (!isPrivileged && activeCopiesCount >= maxCopies) {
      return sendError(res, `Maximum authorized copy limit (${maxCopies} of ${maxCopies}) has already been issued.`, 400);
    }

    const nextIndex = activeCopiesCount + 1;
    const copyCount = await ControlledCopy.countDocuments();
    const copyNumber = `CC-${new Date().getFullYear()}-${String(copyCount + 1).padStart(4, '0')}`;
    const issuedAt = new Date();
    const watermarkText = `CONTROLLED COPY ${nextIndex} of ${maxCopies} | ${req.user.name} | ${issuedAt.toISOString().slice(0, 16).replace('T', ' ')} | ${doc.documentNumber} Rev ${doc.version}`;

    const copy = await ControlledCopy.create({
      copyNumber,
      document: doc._id,
      request: approvedReq?._id || null,
      issuedTo: approvedReq?.requester || req.user._id,
      issuedBy: req.user._id,
      copyIndex: nextIndex,
      totalAuthorizedCopies: maxCopies,
      copyType: ['Print', 'Download', 'Official Issuance'].includes(copyType) ? copyType : 'Print',
      documentVersion: doc.version,
      watermarkText,
      issuedAt
    });

    doc.controlledCopiesIssued = (doc.controlledCopiesIssued || 0) + 1;
    await doc.save();

    await logAuditEvent({
      user: req.user,
      action: copyType === 'Download' ? AUDIT_ACTIONS.CONTROLLED_DOWNLOAD : AUDIT_ACTIONS.CONTROLLED_PRINT,
      entity: 'ControlledCopy',
      entityId: copy._id,
      documentId: doc._id,
      documentNumber: doc.documentNumber,
      details: `Issued ${copyNumber} (${nextIndex} of ${maxCopies}) for ${doc.documentNumber} Rev ${doc.version}.`,
      reason: reason || approvedReq?.reason || 'Authorized Controlled Issuance',
      metadata: {
        documentId: String(doc._id),
        documentNumber: doc.documentNumber,
        copyNumber,
        copyType
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Controlled copy issued and watermarked', copy, 201);
  } catch (error) {
    next(error);
  }
};

export const recallControlledCopy = async (req, res, next) => {
  try {
    const { reason = 'Document superseded or recalled by QA' } = req.body;
    const copy = await ControlledCopy.findById(req.params.id);
    if (!copy) return sendError(res, 'Controlled copy not found', 404);
    copy.status = 'Recalled';
    copy.recalledAt = new Date();
    copy.recallReason = reason;
    await copy.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.SECURITY_CHANGE,
      entity: 'ControlledCopy',
      entityId: copy._id,
      documentId: copy.document,
      details: `Recalled controlled copy [${copy.copyNumber}].`,
      reason,
      metadata: { documentId: String(copy.document), copyNumber: copy.copyNumber },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Controlled copy marked recalled', copy);
  } catch (error) {
    next(error);
  }
};

// ============================
// RELATED DOCS & VERSION DIFF
// ============================
export const getRelatedAndDiff = async (req, res, next) => {
  try {
    const doc = await Document.findById(req.params.id);
    if (!doc) return sendError(res, 'Document not found', 404);

    const orConds = [];
    if (doc.batchNumber) orConds.push({ batchNumber: doc.batchNumber });
    if (doc.product) orConds.push({ product: doc.product });
    const relatedDocs = orConds.length
      ? await Document.find({ _id: { $ne: doc._id }, $or: orConds })
          .select('documentNumber title documentType version status physicalStatus positionCode batchNumber product')
          .limit(20)
      : [];

    const versions = await DocumentVersion.find({ document: doc._id })
      .populate('createdBy', 'name role')
      .sort({ createdAt: -1 });

    const { fromVersion, toVersion } = req.query;
    const vNew = toVersion ? versions.find((v) => v.version === toVersion) : versions[0];
    const vOld = fromVersion ? versions.find((v) => v.version === fromVersion) : versions[1];

    const diffLines = [];
    if (vOld && vNew) {
      const oldText = (vOld.metadataSnapshot?.ocrFullText || vOld.changeSummary || `${vOld.metadataSnapshot?.title || ''}\nDept: ${vOld.metadataSnapshot?.department || ''}`).split('\n');
      const newText = (vNew.metadataSnapshot?.ocrFullText || vNew.changeSummary || `${vNew.metadataSnapshot?.title || ''}\nDept: ${vNew.metadataSnapshot?.department || ''}`).split('\n');
      const oldSet = new Set(oldText.map((l) => l.trim()).filter(Boolean));
      const newSet = new Set(newText.map((l) => l.trim()).filter(Boolean));

      oldText.forEach((line) => {
        const t = line.trim();
        if (t && !newSet.has(t)) diffLines.push({ type: 'removed', text: line });
      });
      newText.forEach((line) => {
        const t = line.trim();
        if (t) diffLines.push({ type: oldSet.has(t) ? 'same' : 'added', text: line });
      });
    }

    return sendSuccess(res, 'Related records and version diff loaded', {
      relatedDocs,
      versions,
      fromVersion: vOld?.version || null,
      toVersion: vNew?.version || null,
      diffLines: diffLines.slice(0, 120)
    });
  } catch (error) {
    next(error);
  }
};

// ============================
// RETENTION RULES MATRIX & OVERRIDE
// ============================
export const getRetentionRules = async (req, res, next) => {
  try {
    await ensureRetentionRules();
    const rules = await RetentionRule.find().sort({ documentType: 1, batchCategory: 1 });
    return sendSuccess(res, 'Retention rules matrix loaded', rules);
  } catch (error) {
    next(error);
  }
};

export const upsertRetentionRule = async (req, res, next) => {
  try {
    const {
      documentType,
      batchCategory = 'All',
      retentionYears = 5,
      startBasis = 'effective',
      alertWindowDays = 60,
      isPermanent = false,
      legalBasis = '',
      recalculateDocs = true
    } = req.body;

    if (!documentType) return sendError(res, 'Document Type is required', 400);

    const rule = await RetentionRule.findOneAndUpdate(
      { documentType, batchCategory },
      {
        documentType,
        batchCategory,
        retentionYears: Number(retentionYears) || 5,
        startBasis,
        alertWindowDays: Number(alertWindowDays) || 60,
        isPermanent: Boolean(isPermanent),
        legalBasis
      },
      { upsert: true, new: true, runValidators: true }
    );

    let recalculatedCount = 0;
    if (recalculateDocs) {
      const matchQuery = { documentType, 'retentionDestruction.isDestroyed': { $ne: true } };
      if (batchCategory !== 'All') matchQuery.batchCategory = batchCategory;
      const docs = await Document.find(matchQuery);
      for (const d of docs) {
        const { isPermanent: perm, destructionDate } = computeDocDestructionDate(d, rule);
        d.retentionYears = rule.retentionYears;
        d.retentionBasis = rule.startBasis;
        d.isPermanentRetention = perm;
        d.destructionDate = destructionDate;
        await d.save();
        recalculatedCount++;
      }
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.SECURITY_CHANGE,
      entity: 'RetentionRule',
      entityId: rule._id,
      details: `Updated retention rule for ${documentType} (${batchCategory}): ${isPermanent ? 'Permanent' : `${retentionYears} yrs from ${startBasis}`}. Recalculated ${recalculatedCount} doc(s).`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Retention rule saved & applied', { rule, recalculatedCount });
  } catch (error) {
    next(error);
  }
};

export const overrideRetentionDate = async (req, res, next) => {
  try {
    const { destructionDate, isPermanentRetention, legalHold, reason } = req.body;
    if (!reason || !reason.trim()) {
      return sendError(res, 'Regulatory reason is required to override retention schedule', 400);
    }

    const doc = await Document.findById(req.params.id);
    if (!doc) return sendError(res, 'Document not found', 404);

    const prevSummary = `${doc.isPermanentRetention ? 'Permanent' : (doc.destructionDate ? doc.destructionDate.toISOString().slice(0, 10) : 'Unset')} (Hold:${doc.legalHold})`;
    if (isPermanentRetention !== undefined) doc.isPermanentRetention = Boolean(isPermanentRetention);
    if (destructionDate !== undefined) doc.destructionDate = destructionDate ? new Date(destructionDate) : null;
    if (legalHold !== undefined) {
      doc.legalHold = Boolean(legalHold);
      doc.destructionStatus = doc.legalHold ? 'On Hold' : (doc.destructionStatus === 'On Hold' ? 'Active' : doc.destructionStatus);
    }
    await doc.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.RETENTION_OVERRIDE,
      entity: 'Document',
      entityId: doc._id,
      previousValue: prevSummary,
      newValue: `${doc.isPermanentRetention ? 'Permanent' : (doc.destructionDate ? doc.destructionDate.toISOString().slice(0, 10) : 'Unset')} (Hold:${doc.legalHold})`,
      reason: reason.trim(),
      details: `QA Retention Override on ${doc.documentNumber}: ${reason.trim()}`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Retention schedule overridden', doc);
  } catch (error) {
    next(error);
  }
};

// ============================
// 5-TAB DESTRUCTION & DOER + VERIFIER WORKFLOW
// ============================
export const getDestructionBuckets = async (req, res, next) => {
  try {
    const docs = await Document.find()
      .populate('currentCustodian', 'name email role')
      .populate('storageLocation', 'code building room')
      .sort({ destructionDate: 1, updatedAt: -1 });

    const requests = await DestructionRequest.find()
      .populate('document', 'documentNumber title documentType batchCategory department positionCode storageLocation')
      .populate('requestedBy', 'name role')
      .populate('approvedBy', 'name role')
      .populate('doer', 'name role')
      .populate('verifier', 'name role')
      .sort({ createdAt: -1 });

    const now = Date.now();
    const soonWindowMs = 60 * 24 * 60 * 60 * 1000;

    const reqByDoc = new Map();
    requests.forEach((r) => {
      if (r.document?._id && !reqByDoc.has(r.document._id.toString())) {
        reqByDoc.set(r.document._id.toString(), r);
      }
    });

    const buckets = { dueSoon: [], queued: [], awaitingVerification: [], destroyed: [], onHold: [], requests };

    docs.forEach((doc) => {
      const latestReq = reqByDoc.get(doc._id.toString());
      if (doc.retentionDestruction?.isDestroyed || doc.destructionStatus === 'Destroyed') {
        buckets.destroyed.push({ doc, request: latestReq || null });
      } else if (doc.legalHold || doc.isPermanentRetention || doc.destructionStatus === 'On Hold') {
        buckets.onHold.push({ doc, request: latestReq || null });
      } else if (latestReq && latestReq.status === 'Awaiting Verification') {
        buckets.awaitingVerification.push({ doc, request: latestReq });
      } else if (latestReq && ['Requested', 'Approved / Queued'].includes(latestReq.status)) {
        buckets.queued.push({ doc, request: latestReq });
      } else {
        const destTime = doc.destructionDate
          ? new Date(doc.destructionDate).getTime()
          : (doc.effectiveDate ? new Date(doc.effectiveDate).getTime() + (doc.retentionYears || 5) * 365 * 24 * 3600 * 1000 : null);
        if (doc.status === 'Obsolete' || doc.status === 'Archived' || doc.destructionStatus === 'Due Soon' || (destTime && destTime <= now + soonWindowMs)) {
          buckets.dueSoon.push({ doc, request: latestReq || null });
        }
      }
    });

    return sendSuccess(res, 'Destruction lifecycle buckets loaded', buckets);
  } catch (error) {
    next(error);
  }
};

export const requestDestructionAction = async (req, res, next) => {
  try {
    const { documentId, requestType = 'Destruction', justification, extensionMonths = 12 } = req.body;
    if (!documentId || !justification?.trim()) {
      return sendError(res, 'Document and regulatory justification are required', 400);
    }

    const doc = await Document.findById(documentId);
    if (!doc) return sendError(res, 'Document not found', 404);
    if (doc.legalHold && requestType === 'Destruction') {
      return sendError(res, 'Blocked: Document is under active Legal Hold', 400);
    }

    const count = await DestructionRequest.countDocuments();
    const destructionNumber = `DST-${new Date().getFullYear()}-${String(count + 1).padStart(4, '0')}`;

    const dReq = await DestructionRequest.create({
      destructionNumber,
      document: doc._id,
      requestType,
      status: 'Requested',
      requestedBy: req.user._id,
      justification: justification.trim(),
      extensionMonths: Number(extensionMonths) || 12
    });

    if (requestType === 'Destruction') {
      doc.destructionStatus = 'Queued';
      await doc.save();
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.DESTRUCTION_REQUEST,
      entity: 'DestructionRequest',
      entityId: dReq._id,
      documentId: doc._id,
      documentNumber: doc.documentNumber,
      reason: justification.trim(),
      details: `Submitted ${requestType} request ${destructionNumber} for ${doc.documentNumber}.`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, `${requestType} request submitted`, dReq, 201);
  } catch (error) {
    next(error);
  }
};

export const approveDestructionRequest = async (req, res, next) => {
  try {
    const { comments = '', password } = req.body;
    const dReq = await DestructionRequest.findById(req.params.id).populate('document');
    if (!dReq) return sendError(res, 'Destruction request not found', 404);

    if (password) {
      const signingUser = await User.findById(req.user._id).select('+password');
      const ok = signingUser && (await signingUser.comparePassword(password));
      if (!ok) return sendError(res, 'Invalid password for QA approval e-signature', 401);
    }

    dReq.approvedBy = req.user._id;
    dReq.approvedAt = new Date();
    dReq.qaComments = comments;

    if (dReq.requestType === 'Extend Retention') {
      const base = dReq.document.destructionDate ? new Date(dReq.document.destructionDate) : new Date();
      base.setMonth(base.getMonth() + (dReq.extensionMonths || 12));
      dReq.document.destructionDate = base;
      dReq.document.destructionStatus = 'Active';
      await dReq.document.save();
      dReq.status = 'Extended';
      await dReq.save();
      await logAuditEvent({
        user: req.user,
        action: AUDIT_ACTIONS.RETENTION_OVERRIDE,
        entity: 'DestructionRequest',
        entityId: dReq._id,
        documentId: dReq.document._id,
        documentNumber: dReq.document.documentNumber,
        details: `Approved ${dReq.extensionMonths}-month retention extension for ${dReq.document.documentNumber} until ${base.toISOString().slice(0, 10)}.`,
        ipAddress: req.ip || '127.0.0.1'
      });
      return sendSuccess(res, 'Retention extension approved', dReq);
    }

    dReq.status = 'Approved / Queued';
    await dReq.save();

    const doers = await User.find({ role: { $in: [ROLES.ARCHIVIST, ROLES.DOCUMENT_CONTROLLER, ROLES.ADMIN] } }).limit(5);
    for (const d of doers) {
      await Notification.create({
        recipient: d._id,
        title: `Destruction Queued: ${dReq.document?.documentNumber}`,
        message: `${dReq.destructionNumber} approved by QA. Proceed with Doer physical destruction & QR scan.`,
        type: 'warning',
        link: '/workflow/review-retention'
      });
    }

    return sendSuccess(res, 'Destruction request approved and queued for Doer execution', dReq);
  } catch (error) {
    next(error);
  }
};

export const executeDoerDestruction = async (req, res, next) => {
  try {
    const { scannedCode = '', destructionMethod = 'Certified Cross-Cut Shredding', evidencePhotoDataUrl = '', password } = req.body;
    const dReq = await DestructionRequest.findById(req.params.id).populate('document');
    if (!dReq) return sendError(res, 'Destruction request not found', 404);
    if (!['Approved / Queued', 'Rejected'].includes(dReq.status)) {
      return sendError(res, `Request status (${dReq.status}) is not eligible for Doer execution`, 400);
    }

    if (scannedCode && dReq.document?.documentNumber) {
      const clean = scannedCode.trim().toLowerCase();
      if (!clean.includes(dReq.document.documentNumber.toLowerCase()) && clean !== dReq.document._id.toString().toLowerCase()) {
        return sendError(res, `QR Verification Mismatch: Expected ${dReq.document.documentNumber}`, 400);
      }
    }

    if (!password) return sendError(res, 'Doer password is required for 21 CFR Part 11 attestation', 400);
    const signingUser = await User.findById(req.user._id).select('+password');
    const ok = signingUser && (await signingUser.comparePassword(password));
    if (!ok) return sendError(res, 'Invalid password for Doer e-signature', 401);

    dReq.doer = req.user._id;
    dReq.doerExecutedAt = new Date();
    dReq.scannedQrVerified = true;
    dReq.destructionMethod = destructionMethod;
    dReq.evidencePhotoDataUrl = evidencePhotoDataUrl;
    dReq.doerSignature = {
      signedBy: `${req.user.name} (${req.user.role})`,
      signedAt: new Date()
    };
    dReq.status = 'Awaiting Verification';
    await dReq.save();

    if (dReq.document) {
      await Document.findByIdAndUpdate(dReq.document._id, { destructionStatus: 'Awaiting Verification' });
    }

    const verifiers = await User.find({ role: { $in: [ROLES.VERIFIER, ROLES.QA_MANAGER, ROLES.QA, ROLES.ADMIN] }, _id: { $ne: req.user._id } }).limit(5);
    for (const v of verifiers) {
      await Notification.create({
        recipient: v._id,
        title: `Verification Required: ${dReq.document?.documentNumber}`,
        message: `Doer ${req.user.name} executed destruction on ${dReq.destructionNumber}. Independent Verifier sign-off needed.`,
        type: 'info',
        link: '/workflow/review-retention'
      });
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.DESTRUCTION_DOER,
      entity: 'DestructionRequest',
      entityId: dReq._id,
      documentId: dReq.document?._id || null,
      documentNumber: dReq.document?.documentNumber || '',
      details: `Doer ${req.user.name} completed destruction (${destructionMethod}) for ${dReq.document?.documentNumber}; awaiting independent Verifier sign-off.`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Doer execution logged; awaiting independent Verifier sign-off', dReq);
  } catch (error) {
    next(error);
  }
};

export const verifyDestruction = async (req, res, next) => {
  try {
    const { decision = 'Approved', remarks = '', password } = req.body;
    const dReq = await DestructionRequest.findById(req.params.id).populate('document');
    if (!dReq) return sendError(res, 'Destruction request not found', 404);
    if (dReq.status !== 'Awaiting Verification') {
      return sendError(res, 'Request is not in Awaiting Verification state', 400);
    }

    if (dReq.doer && dReq.doer.toString() === req.user._id.toString()) {
      return sendError(res, 'Segregation of Duties Violation: Verifier must be a different person than the Doer.', 403);
    }

    if (!password) return sendError(res, 'Verifier password is required for 21 CFR Part 11 sign-off', 400);
    const signingUser = await User.findById(req.user._id).select('+password');
    const ok = signingUser && (await signingUser.comparePassword(password));
    if (!ok) return sendError(res, 'Invalid password for Verifier e-signature', 401);

    dReq.verifier = req.user._id;
    dReq.verifiedAt = new Date();
    dReq.verifierDecision = decision;
    dReq.verifierRemarks = remarks;
    dReq.verifierSignature = {
      signedBy: `${req.user.name} (${req.user.role})`,
      signedAt: new Date()
    };

    if (decision === 'Rejected') {
      dReq.status = 'Rejected';
      await dReq.save();
      if (dReq.document) {
        await Document.findByIdAndUpdate(dReq.document._id, { destructionStatus: 'Queued' });
      }
      await logAuditEvent({
        user: req.user,
        action: AUDIT_ACTIONS.DESTRUCTION_VERIFY,
        entity: 'DestructionRequest',
        entityId: dReq._id,
        documentId: dReq.document?._id || null,
        documentNumber: dReq.document?.documentNumber || '',
        details: `Verifier REJECTED destruction verification for ${dReq.document?.documentNumber}: ${remarks}`,
        ipAddress: req.ip || '127.0.0.1'
      });
      return sendSuccess(res, 'Destruction verification rejected and returned to Doer queue', dReq);
    }

    const codCount = await DestructionRequest.countDocuments({ status: 'Completed' });
    dReq.certificateNumber = `COD-${new Date().getFullYear()}-${String(codCount + 1).padStart(4, '0')}`;
    dReq.status = 'Completed';
    await dReq.save();

    if (dReq.document) {
      const doc = await Document.findById(dReq.document._id);
      if (doc) {
        const oldLocId = doc.storageLocation;
        const oldSlot = doc.slotPosition;
        doc.status = 'Obsolete';
        doc.physicalStatus = PHYSICAL_STATUSES.DESTROYED;
        doc.destructionStatus = 'Destroyed';
        doc.retentionDestruction = {
          isDestroyed: true,
          destroyedAt: new Date(),
          destroyedBy: req.user._id,
          destructionMethod: dReq.destructionMethod,
          destructionReason: dReq.justification,
          authorizedBy: req.user.name,
          witnessedBy: `${dReq.doerSignature?.signedBy || 'Doer'} / Verifier: ${req.user.name}`,
          certificateNumber: dReq.certificateNumber
        };
        await doc.save();

        await ControlledCopy.updateMany(
          { document: doc._id, status: 'Active' },
          { status: 'Destroyed', recalledAt: new Date(), recallReason: `Source record destroyed (${dReq.certificateNumber})` }
        );

        if (oldLocId && oldSlot > 0) {
          await renumberSetAfterPermanentRemoval({
            storageLocationId: oldLocId,
            removedSlot: oldSlot,
            triggerReason: `Permanent Destruction (${dReq.certificateNumber})`,
            actor: req.user
          });
        }
      }
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.DESTRUCTION_VERIFY,
      entity: 'DestructionRequest',
      entityId: dReq._id,
      documentId: dReq.document?._id || null,
      documentNumber: dReq.document?.documentNumber || '',
      details: `Verifier APPROVED & certified physical destruction [${dReq.certificateNumber}] for ${dReq.document?.documentNumber}.`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Destruction verified & Certificate of Destruction issued', dReq);
  } catch (error) {
    next(error);
  }
};
