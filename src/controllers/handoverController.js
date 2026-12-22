import Handover from '../models/Handover.js';
import Document from '../models/Document.js';
import StorageLocation from '../models/StorageLocation.js';
import Approval from '../models/Approval.js';
import Notification from '../models/Notification.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { logAuditEvent } from '../services/auditService.js';
import { buildPositionCode, renumberSetAfterPermanentRemoval } from '../services/positionService.js';
import { AUDIT_ACTIONS, PHYSICAL_STATUSES } from '../constants/index.js';

export const getHandovers = async (req, res, next) => {
  try {
    const { status, myOnly, handoverType } = req.query;
    const filter = {};

    if (status) filter.status = status;
    if (handoverType) filter.handoverType = handoverType;
    if (myOnly === 'true') {
      filter.$or = [
        { previousCustodian: req.user._id },
        { newCustodian: req.user._id },
        { initiatedBy: req.user._id }
      ];
    }

    const handovers = await Handover.find(filter)
      .populate({
        path: 'documents',
        select: 'documentNumber title version status physicalStatus positionCode isPositionChanged storageLocation',
        populate: { path: 'storageLocation', select: 'code setCode building area' }
      })
      .populate('previousCustodian', 'name email department employeeId')
      .populate('newCustodian', 'name email department employeeId')
      .populate('initiatedBy', 'name email')
      .populate('targetLocation', 'code setCode building area')
      .sort({ createdAt: -1 });

    return sendSuccess(res, 'Handovers retrieved', handovers);
  } catch (error) {
    next(error);
  }
};

export const createHandover = async (req, res, next) => {
  try {
    const {
      documentIds,
      newCustodianId,
      reason,
      remarks = '',
      handoverType = 'Custodian Change',
      targetLocationId = null,
      isEmployeeExit = false
    } = req.body;

    if (!documentIds || !Array.isArray(documentIds) || documentIds.length === 0 || !newCustodianId || !reason) {
      return sendError(res, 'Document list, new custodian/receiver, and reason are required', 400);
    }

    const docs = await Document.find({ _id: { $in: documentIds } });
    if (docs.length === 0) {
      return sendError(res, 'No valid documents found for handover', 404);
    }

    const previousCustodianId = docs[0].currentCustodian || req.user._id;
    const count = await Handover.countDocuments();
    const handoverNumber = `HND-2026-${String(count + 1).padStart(4, '0')}`;

    const handover = await Handover.create({
      handoverNumber,
      handoverType,
      isEmployeeExit: Boolean(isEmployeeExit),
      documents: docs.map((d) => d._id),
      previousCustodian: previousCustodianId,
      newCustodian: newCustodianId,
      initiatedBy: req.user._id,
      targetLocation: targetLocationId || null,
      reason,
      remarks,
      status: 'Pending Acceptance'
    });

    // Hold physical position as In Transit without renumbering (PDF Slide 27 & 32)
    await Document.updateMany(
      { _id: { $in: docs.map((d) => d._id) } },
      { $set: { physicalStatus: PHYSICAL_STATUSES.IN_TRANSIT } }
    );

    // Custodian change requires QA Approval (PDF Slide 32)
    if (handoverType === 'Custodian Change' || handoverType === 'Bulk') {
      await Approval.create({
        handover: handover._id,
        document: docs[0]._id,
        type: 'Custody Transfer',
        approver: newCustodianId,
        status: 'Pending',
        comments: `${handoverType} ${handoverNumber} initiated by ${req.user.name}. Reason: ${reason}`
      });
    }

    await Notification.create({
      recipient: newCustodianId,
      title: `${handoverType} Pending: ${handoverNumber}`,
      message: `${req.user.name} initiated ${handoverType.toLowerCase()} of ${docs.length} document(s) to you. Scan & accept on arrival.`,
      type: 'info',
      link: '/physical/custody'
    });

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.HANDOVER,
      entity: 'Handover',
      entityId: handover._id,
      details: `Initiated ${handoverType} [${handoverNumber}] for ${docs.length} document(s).`,
      reason,
      metadata: {
        handoverNumber,
        handoverType,
        documentIds: docs.map((d) => String(d._id))
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Handover initiated successfully', handover, 201);
  } catch (error) {
    next(error);
  }
};

/**
 * Employee-Exit Helper: Move ALL custody assigned to a departing user in one go (PDF Slide 32)
 */
export const createEmployeeExitHandover = async (req, res, next) => {
  try {
    const { departingUserId, newCustodianId, reason = 'Employee exit / role transition bulk custody transfer' } = req.body;
    if (!departingUserId || !newCustodianId) {
      return sendError(res, 'Departing user and receiving custodian are required', 400);
    }

    const docs = await Document.find({
      currentCustodian: departingUserId,
      destructionStatus: { $ne: 'Destroyed' }
    }).select('_id');

    if (docs.length === 0) {
      return sendError(res, 'No active documents found under departing custodian.', 404);
    }

    req.body = {
      documentIds: docs.map((d) => d._id),
      newCustodianId,
      reason,
      handoverType: 'Bulk',
      isEmployeeExit: true,
      remarks: `Employee-Exit Bulk Transfer (${docs.length} records)`
    };
    return createHandover(req, res, next);
  } catch (error) {
    next(error);
  }
};

export const acceptHandover = async (req, res, next) => {
  try {
    const handover = await Handover.findById(req.params.id).populate('documents');
    if (!handover) return sendError(res, 'Handover record not found', 404);

    if (handover.status !== 'Pending Acceptance') {
      return sendError(res, `Cannot accept handover in '${handover.status}' state`, 400);
    }

    const isNewCustodian = String(handover.newCustodian) === String(req.user._id);
    const isAdminOrQA = ['Admin', 'QA', 'QA Manager'].includes(req.user.role);

    if (!isNewCustodian && !isAdminOrQA) {
      return sendError(res, 'Only the designated receiver (or authorized Admin/QA) can accept this handover', 403);
    }

    const { remarks = '', scannedDocumentIds = [] } = req.body;

    handover.status = 'Accepted';
    handover.acceptedDate = new Date();
    handover.scannedDocumentIds = Array.isArray(scannedDocumentIds) && scannedDocumentIds.length > 0
      ? scannedDocumentIds
      : handover.documents.map((d) => d._id);

    if (remarks) {
      handover.remarks = handover.remarks ? `${handover.remarks} | ${remarks}` : remarks;
    }

    const sig = {
      signedBy: `${req.user.name} (${req.user.employeeId || req.user.email})`,
      signedAt: new Date(),
      meaning: `I verify physical receipt & accept ${handover.handoverType} in compliance with 21 CFR Part 11.`
    };
    handover.acceptanceSignature = sig;
    await handover.save();

    await Approval.updateMany(
      { handover: handover._id, status: 'Pending' },
      {
        status: 'Approved',
        actionDate: new Date(),
        electronicSignature: sig
      }
    );

    const docIds = handover.documents.map((d) => d._id);

    // Apply effect depending on handover type (PDF Slide 31 & 32)
    if (handover.handoverType === 'Physical') {
      await Document.updateMany(
        { _id: { $in: docIds } },
        {
          $set: {
            currentHolder: handover.newCustodian,
            physicalStatus: PHYSICAL_STATUSES.STORED
          }
        }
      );
    } else if (handover.handoverType === 'Location Transfer' && handover.targetLocation) {
      const targetLoc = await StorageLocation.findById(handover.targetLocation);
      if (targetLoc) {
        for (const docObj of handover.documents) {
          const d = await Document.findById(docObj._id).populate('storageLocation');
          if (!d) continue;
          const oldLocId = d.storageLocation?._id;
          const oldSlot = d.slotPosition;
          const oldCode = d.positionCode || d.storageLocation?.code || 'Unknown';
          const countInTarget = await Document.countDocuments({ storageLocation: targetLoc._id, destructionStatus: { $ne: 'Destroyed' } });
          const nextSlot = countInTarget + 1;
          const newCode = buildPositionCode(targetLoc, nextSlot);

          d.storageLocation = targetLoc._id;
          d.slotPosition = nextSlot;
          d.positionCode = newCode;
          d.physicalStatus = PHYSICAL_STATUSES.STORED;
          d.currentHolder = handover.newCustodian;
          if (!d.previousPositionCodes.includes(oldCode)) d.previousPositionCodes.push(oldCode);
          d.locationHistory.push({
            oldCode,
            newCode,
            reason: `Handover Location Transfer ${handover.handoverNumber}`,
            changedBy: req.user._id,
            changedByName: req.user.name
          });
          await d.save();

          if (oldLocId && String(oldLocId) !== String(targetLoc._id)) {
            await renumberSetAfterPermanentRemoval({
              locationId: oldLocId,
              removedSlotPosition: oldSlot,
              triggerReason: 'Permanent Removal',
              reasonDetails: `Location transfer handover ${handover.handoverNumber}`,
              user: req.user
            });
          }
        }
      }
    } else {
      // Custodian Change or Bulk
      await Document.updateMany(
        { _id: { $in: docIds } },
        {
          $set: {
            currentCustodian: handover.newCustodian,
            currentHolder: handover.newCustodian,
            physicalStatus: PHYSICAL_STATUSES.STORED
          }
        }
      );
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.HANDOVER,
      entity: 'Handover',
      entityId: handover._id,
      details: `${handover.handoverType} [${handover.handoverNumber}] accepted & e-signed by ${req.user.name}.`,
      signature: {
        signerName: sig.signedBy,
        signerRole: req.user.role,
        meaning: sig.meaning,
        signedAt: sig.signedAt
      },
      metadata: {
        handoverNumber: handover.handoverNumber,
        handoverType: handover.handoverType,
        documentIds: handover.documents.map((d) => String(d._id || d))
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Handover accepted and custody updated', handover);
  } catch (error) {
    next(error);
  }
};

export const rejectHandover = async (req, res, next) => {
  try {
    const { reason = 'Rejected by designated receiver' } = req.body;
    const handover = await Handover.findById(req.params.id);
    if (!handover) return sendError(res, 'Handover record not found', 404);

    if (handover.status !== 'Pending Acceptance') {
      return sendError(res, `Cannot reject handover in '${handover.status}' state`, 400);
    }

    handover.status = 'Rejected';
    handover.rejectedDate = new Date();
    handover.rejectionReason = reason;
    await handover.save();

    // Restore documents back to Stored
    await Document.updateMany(
      { _id: { $in: handover.documents }, physicalStatus: PHYSICAL_STATUSES.IN_TRANSIT },
      { $set: { physicalStatus: PHYSICAL_STATUSES.STORED } }
    );

    await Approval.updateMany(
      { handover: handover._id, status: 'Pending' },
      { status: 'Rejected', actionDate: new Date(), comments: reason }
    );

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.HANDOVER,
      entity: 'Handover',
      entityId: handover._id,
      documentIds: handover.documents,
      details: `Handover [${handover.handoverNumber}] rejected by ${req.user.name}. Reason: ${reason}`,
      reason,
      metadata: {
        handoverNumber: handover.handoverNumber,
        handoverType: handover.handoverType,
        documentIds: handover.documents.map((d) => String(d._id || d))
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Handover transfer rejected', handover);
  } catch (error) {
    next(error);
  }
};
