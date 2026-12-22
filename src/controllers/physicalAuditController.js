import PhysicalAudit from '../models/PhysicalAudit.js';
import Document from '../models/Document.js';
import StorageLocation from '../models/StorageLocation.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { logAuditEvent } from '../services/auditService.js';
import { AUDIT_ACTIONS } from '../constants/index.js';
import { assignNextSlot, renumberSetAfterPermanentRemoval } from '../services/positionService.js';

export const getAudits = async (req, res, next) => {
  try {
    const { status, locationId } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (locationId) filter.storageLocation = locationId;

    const audits = await PhysicalAudit.find(filter)
      .populate('auditor', 'name email department employeeId')
      .populate('storageLocation')
      .populate('items.document', 'documentNumber title version status')
      .sort({ createdAt: -1 });

    return sendSuccess(res, 'Physical audits retrieved', audits);
  } catch (error) {
    next(error);
  }
};

export const getAuditById = async (req, res, next) => {
  try {
    const audit = await PhysicalAudit.findById(req.params.id)
      .populate('auditor', 'name email department employeeId')
      .populate('storageLocation')
      .populate('items.document', 'documentNumber title version status physicalStatus currentCustodian fileNumber boxNumber');

    if (!audit) return sendError(res, 'Audit not found', 404);

    return sendSuccess(res, 'Audit details retrieved', audit);
  } catch (error) {
    next(error);
  }
};

export const createAudit = async (req, res, next) => {
  try {
    const { title, scheduledDate, storageLocationId, notes = '' } = req.body;

    if (!title || !scheduledDate || !storageLocationId) {
      return sendError(res, 'Audit title, scheduled date, and target storage location are required', 400);
    }

    const loc = await StorageLocation.findById(storageLocationId);
    if (!loc) return sendError(res, 'Target storage location not found', 404);

    // Find all documents expected to be stored in this location
    const expectedDocs = await Document.find({ storageLocation: loc._id });

    const auditItems = expectedDocs.map(doc => ({
      document: doc._id,
      expectedLocation: loc.code,
      actualLocation: '',
      status: 'Pending',
      qrVerified: false,
      condition: 'Not Assessed',
      notes: ''
    }));

    const count = await PhysicalAudit.countDocuments();
    const auditNumber = `AUD-2026-${String(count + 1).padStart(4, '0')}`;

    const audit = new PhysicalAudit({
      auditNumber,
      title,
      scheduledDate: new Date(scheduledDate),
      auditor: req.user._id,
      storageLocation: loc._id,
      status: 'Scheduled',
      summary: {
        expectedCount: auditItems.length,
        foundCount: 0,
        missingCount: 0,
        misplacedCount: 0
      },
      items: auditItems,
      findings: notes
    });

    await audit.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.PHYSICAL_AUDIT,
      entity: 'PhysicalAudit',
      entityId: audit._id,
      details: `Scheduled physical inventory audit [${auditNumber}] at location ${loc.code} with ${auditItems.length} expected records.`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Physical audit scheduled successfully', audit, 201);
  } catch (error) {
    next(error);
  }
};

export const verifyAuditItem = async (req, res, next) => {
  try {
    const { itemId, status, qrVerified = false, condition = 'Good', actualLocation = '', notes = '' } = req.body;
    const audit = await PhysicalAudit.findById(req.params.id);

    if (!audit) return sendError(res, 'Audit not found', 404);

    const item = audit.items.id(itemId);
    if (!item) return sendError(res, 'Audit item not found', 404);

    item.status = status || item.status;
    item.qrVerified = qrVerified;
    item.condition = condition;
    item.actualLocation = actualLocation || item.expectedLocation;
    item.notes = notes;

    // Recalculate summary
    let found = 0;
    let missing = 0;
    let misplaced = 0;
    let unexpected = 0;

    audit.items.forEach(it => {
      if (it.status === 'Found') found++;
      else if (it.status === 'Missing') missing++;
      else if (it.status === 'Misplaced') misplaced++;
      else if (it.status === 'Unexpected') unexpected++;
    });

    audit.summary.foundCount = found;
    audit.summary.missingCount = missing;
    audit.summary.misplacedCount = misplaced;
    audit.summary.unexpectedCount = unexpected;
    audit.status = 'In Progress';

    await audit.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.PHYSICAL_AUDIT,
      entity: 'PhysicalAudit',
      entityId: audit._id,
      documentId: item.document,
      details: `Physical audit [${audit.auditNumber}] item verified as '${item.status}' (Condition: ${item.condition}, QR: ${item.qrVerified ? 'Yes' : 'No'}).`,
      reason: notes,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Audit item reconciled', audit);
  } catch (error) {
    next(error);
  }
};

export const logUnexpectedItem = async (req, res, next) => {
  try {
    const { documentNumber = '', documentId = '', notes = '' } = req.body;
    const audit = await PhysicalAudit.findById(req.params.id).populate('storageLocation');
    if (!audit) return sendError(res, 'Audit not found', 404);

    let doc = null;
    if (documentId) {
      doc = await Document.findById(documentId).populate('storageLocation');
    } else if (documentNumber) {
      doc = await Document.findOne({
        documentNumber: { $regex: `^${documentNumber.trim()}$`, $options: 'i' }
      }).populate('storageLocation');
    }

    if (!doc) return sendError(res, 'Scanned document not found in master catalog', 404);

    const existing = audit.items.find((i) => i.document?.toString() === doc._id.toString());
    if (existing) {
      existing.status = 'Found';
      existing.qrVerified = true;
      existing.actualLocation = audit.storageLocation?.code || '';
    } else {
      audit.items.push({
        document: doc._id,
        expectedLocation: doc.positionCode || doc.storageLocation?.code || 'Different Location',
        actualLocation: audit.storageLocation?.code || '',
        status: 'Unexpected',
        qrVerified: true,
        condition: 'Good',
        notes: notes || 'Unexpected binder discovered at audited shelf'
      });
    }

    let found = 0;
    let missing = 0;
    let misplaced = 0;
    let unexpected = 0;
    audit.items.forEach((it) => {
      if (it.status === 'Found') found++;
      else if (it.status === 'Missing') missing++;
      else if (it.status === 'Misplaced') misplaced++;
      else if (it.status === 'Unexpected') unexpected++;
    });
    audit.summary.foundCount = found;
    audit.summary.missingCount = missing;
    audit.summary.misplacedCount = misplaced;
    audit.summary.unexpectedCount = unexpected;
    audit.status = 'In Progress';
    await audit.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.PHYSICAL_AUDIT,
      entity: 'PhysicalAudit',
      entityId: audit._id,
      documentId: doc._id,
      documentNumber: doc.documentNumber,
      details: `Physical audit [${audit.auditNumber}] scanned ${doc.documentNumber} at ${audit.storageLocation?.code || 'shelf'}.`,
      reason: notes,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Unexpected binder logged on audit checklist', audit);
  } catch (error) {
    next(error);
  }
};

export const applyCorrectiveAction = async (req, res, next) => {
  try {
    const { itemId, actionType, deviationRef = '' } = req.body;
    const audit = await PhysicalAudit.findById(req.params.id).populate('storageLocation');
    if (!audit) return sendError(res, 'Audit not found', 404);

    const item = audit.items.id(itemId);
    if (!item) return sendError(res, 'Audit item not found', 404);

    const doc = await Document.findById(item.document).populate('storageLocation');
    if (!doc) return sendError(res, 'Document record not found', 404);

    if (actionType === 'update_location') {
      const oldLocId = doc.storageLocation?._id;
      const oldPos = doc.positionCode;
      const oldSlot = doc.slotPosition;
      const slotInfo = await assignNextSlot(audit.storageLocation._id);

      if (oldPos) {
        doc.previousPositionCodes = doc.previousPositionCodes || [];
        doc.previousPositionCodes.push(oldPos);
      }
      doc.locationHistory = doc.locationHistory || [];
      doc.locationHistory.push({
        fromLocationCode: oldPos,
        toLocationCode: slotInfo.positionCode,
        changedBy: req.user._id,
        changedAt: new Date(),
        reason: `Audit corrective relocation (${audit.auditNumber})`
      });
      doc.storageLocation = audit.storageLocation._id;
      doc.slotPosition = slotInfo.slotPosition;
      doc.positionCode = slotInfo.positionCode;
      doc.isPositionChanged = true;
      await doc.save();

      if (oldLocId && oldLocId.toString() !== audit.storageLocation._id.toString()) {
        await renumberSetAfterPermanentRemoval({
          storageLocationId: oldLocId,
          removedSlot: oldSlot,
          triggerReason: `Audit corrective relocation (${audit.auditNumber})`,
          actor: req.user
        });
      }

      item.status = 'Found';
      item.expectedLocation = slotInfo.positionCode;
      item.actualLocation = slotInfo.positionCode;
      item.notes = `Resolved: relocated to ${slotInfo.positionCode}`;
    } else if (actionType === 'mark_missing') {
      doc.physicalStatus = 'Missing';
      await doc.save();
      item.status = 'Missing';
      item.deviationRef = deviationRef || `DEV-${new Date().getFullYear()}-${String(Date.now()).slice(-4)}`;
      item.notes = `Escalated as Missing (${item.deviationRef})`;

      await logAuditEvent({
        user: req.user,
        action: AUDIT_ACTIONS.REPORT_MISSING,
        entity: 'Document',
        entityId: doc._id,
        details: `Reported document ${doc.documentNumber} missing during audit ${audit.auditNumber} [Deviation: ${item.deviationRef}].`,
        reason: item.deviationRef,
        ipAddress: req.ip || '127.0.0.1'
      });
    } else {
      return sendError(res, 'Unsupported corrective action type', 400);
    }

    let found = 0;
    let missing = 0;
    let misplaced = 0;
    let unexpected = 0;
    audit.items.forEach((it) => {
      if (it.status === 'Found') found++;
      else if (it.status === 'Missing') missing++;
      else if (it.status === 'Misplaced') misplaced++;
      else if (it.status === 'Unexpected') unexpected++;
    });
    audit.summary.foundCount = found;
    audit.summary.missingCount = missing;
    audit.summary.misplacedCount = misplaced;
    audit.summary.unexpectedCount = unexpected;
    await audit.save();

    return sendSuccess(res, 'Corrective action applied', audit);
  } catch (error) {
    next(error);
  }
};

export const completeAudit = async (req, res, next) => {
  try {
    const { findings = '', correctiveActions = '' } = req.body;
    const audit = await PhysicalAudit.findById(req.params.id).populate('storageLocation');

    if (!audit) return sendError(res, 'Audit not found', 404);

    const hasDiscrepancy = audit.summary.missingCount > 0 || audit.summary.misplacedCount > 0;
    audit.status = hasDiscrepancy ? 'Discrepancy Found' : 'Completed';
    audit.conductedDate = new Date();
    audit.findings = findings;
    audit.correctiveActions = correctiveActions;
    audit.signOff = {
      signedBy: `${req.user.name} (${req.user.role})`,
      signedAt: new Date()
    };

    await audit.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.PHYSICAL_AUDIT,
      entity: 'PhysicalAudit',
      entityId: audit._id,
      details: `Completed physical audit ${audit.auditNumber} at ${audit.storageLocation?.code}. Found: ${audit.summary.foundCount}, Missing: ${audit.summary.missingCount}, Misplaced: ${audit.summary.misplacedCount}.`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Physical audit signed off and finalized', audit);
  } catch (error) {
    next(error);
  }
};

