import bcrypt from 'bcryptjs';
import RetrievalList from '../models/RetrievalList.js';
import Document from '../models/Document.js';
import StorageLocation from '../models/StorageLocation.js';
import User from '../models/User.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { logAuditEvent } from '../services/auditService.js';
import { AUDIT_ACTIONS } from '../constants/index.js';
import { assignNextSlot, renumberSetAfterPermanentRemoval } from '../services/positionService.js';

const buildLocSortTuple = (item) => [
  item.building || 'ZZZ',
  item.room || 'ZZZ',
  item.aisle || 'ZZZ',
  item.rack || 'ZZZ',
  item.section || 'ZZZ',
  item.setCode || 'ZZZ',
  Number(item.slotPosition) || 999999
];

const compareWalkingOrder = (a, b) => {
  const ta = buildLocSortTuple(a);
  const tb = buildLocSortTuple(b);
  for (let i = 0; i < ta.length; i++) {
    if (ta[i] < tb[i]) return -1;
    if (ta[i] > tb[i]) return 1;
  }
  return 0;
};

const extractItemFromDoc = (doc, requestedQuery, matchConfidence, matchScore) => {
  const loc = doc.storageLocation || {};
  return {
    document: doc._id,
    requestedQuery,
    matchConfidence,
    matchScore,
    positionCode: doc.positionCode || loc.code || 'Unassigned',
    building: loc.building || '',
    room: loc.room || '',
    aisle: loc.aisle || '',
    rack: loc.rack || '',
    section: loc.section || '',
    setCode: loc.setCode || loc.code || '',
    slotPosition: doc.slotPosition || 0,
    pickStatus: 'Pending'
  };
};

export const getRetrievalLists = async (req, res, next) => {
  try {
    const { status } = req.query;
    const filter = {};
    if (status) filter.status = status;

    const lists = await RetrievalList.find(filter)
      .populate('requestedBy', 'name email role employeeId')
      .populate('assignedPicker', 'name email role employeeId')
      .populate('items.document', 'documentNumber title version status physicalStatus positionCode batchNumber product storageLocation')
      .sort({ createdAt: -1 });

    return sendSuccess(res, 'Retrieval lists fetched', lists);
  } catch (error) {
    next(error);
  }
};

export const getRetrievalListById = async (req, res, next) => {
  try {
    const list = await RetrievalList.findById(req.params.id)
      .populate('requestedBy', 'name email role employeeId')
      .populate('assignedPicker', 'name email role employeeId')
      .populate({
        path: 'items.document',
        populate: { path: 'storageLocation currentCustodian', select: 'code building room aisle rack section setCode name email' }
      });

    if (!list) return sendError(res, 'Retrieval list not found', 404);
    return sendSuccess(res, 'Retrieval list details fetched', list);
  } catch (error) {
    next(error);
  }
};

export const createRetrievalList = async (req, res, next) => {
  try {
    const { title, auditorName, inspectionRef = '', rawInputText = '', documentIds = [], notes = '' } = req.body;
    if (!title || !auditorName) {
      return sendError(res, 'List title and auditor/inspector name are required', 400);
    }

    const items = [];
    const seenDocIds = new Set();

    if (Array.isArray(documentIds) && documentIds.length > 0) {
      const docs = await Document.find({ _id: { $in: documentIds } }).populate('storageLocation');
      docs.forEach((doc) => {
        seenDocIds.add(doc._id.toString());
        items.push(extractItemFromDoc(doc, doc.documentNumber, 'Exact', 100));
      });
    }

    if (rawInputText && rawInputText.trim()) {
      const tokens = rawInputText
        .split(/[\r\n,;]+/)
        .map((t) => t.trim())
        .filter(Boolean);

      for (const token of tokens) {
        const cleanToken = token.replace(/^["']|["']$/g, '').trim();
        if (!cleanToken) continue;

        let doc = await Document.findOne({
          documentNumber: { $regex: `^${cleanToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' }
        }).populate('storageLocation');

        if (doc) {
          if (!seenDocIds.has(doc._id.toString())) {
            seenDocIds.add(doc._id.toString());
            items.push(extractItemFromDoc(doc, cleanToken, 'Exact', 100));
          }
          continue;
        }

        doc = await Document.findOne({
          batchNumber: { $regex: `^${cleanToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' }
        }).populate('storageLocation');

        if (doc) {
          if (!seenDocIds.has(doc._id.toString())) {
            seenDocIds.add(doc._id.toString());
            items.push(extractItemFromDoc(doc, cleanToken, 'Batch', 90));
          }
          continue;
        }

        const safeRegex = new RegExp(cleanToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        doc = await Document.findOne({
          $or: [{ title: safeRegex }, { documentNumber: safeRegex }, { batchNumber: safeRegex }, { product: safeRegex }]
        }).populate('storageLocation');

        if (doc) {
          if (!seenDocIds.has(doc._id.toString())) {
            seenDocIds.add(doc._id.toString());
            items.push(extractItemFromDoc(doc, cleanToken, 'Fuzzy', 72));
          }
        } else {
          items.push({
            document: null,
            requestedQuery: cleanToken,
            matchConfidence: 'Unmatched',
            matchScore: 0,
            positionCode: 'Not Found',
            pickStatus: 'Unavailable',
            notes: 'No matching record in master repository'
          });
        }
      }
    }

    if (items.length === 0) {
      return sendError(res, 'Provide at least one document ID or line of text/CSV to build a pick list', 400);
    }

    items.sort(compareWalkingOrder);

    const count = await RetrievalList.countDocuments();
    const listNumber = `RET-${new Date().getFullYear()}-${String(count + 1).padStart(4, '0')}`;

    const list = await RetrievalList.create({
      listNumber,
      title: title.trim(),
      auditorName: auditorName.trim(),
      inspectionRef: inspectionRef.trim(),
      rawInputText,
      requestedBy: req.user._id,
      assignedPicker: req.user._id,
      items,
      status: 'Draft',
      notes
    });

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.RETRIEVAL,
      entity: 'RetrievalList',
      entityId: list._id,
      documentIds: Array.from(seenDocIds),
      details: `Created audit retrieval pick list ${listNumber} for ${auditorName} (${items.length} requested records sorted in walking order).`,
      metadata: { documentIds: Array.from(seenDocIds), listNumber, auditorName },
      ipAddress: req.ip || '127.0.0.1'
    });

    const populated = await RetrievalList.findById(list._id)
      .populate('requestedBy', 'name email role')
      .populate('items.document', 'documentNumber title positionCode physicalStatus batchNumber');

    return sendSuccess(res, 'Retrieval pick list generated in walking order', populated, 201);
  } catch (error) {
    next(error);
  }
};

export const scanPickItem = async (req, res, next) => {
  try {
    const { itemId, scannedCode = '', markMissing = false, notes = '' } = req.body;
    const list = await RetrievalList.findById(req.params.id).populate('items.document');
    if (!list) return sendError(res, 'Retrieval list not found', 404);

    if (list.status === 'Closed') {
      return sendError(res, 'Retrieval list is already closed', 400);
    }

    const item = list.items.id(itemId);
    if (!item) return sendError(res, 'Pick list item not found', 404);

    if (markMissing) {
      item.pickStatus = 'Misplaced';
      item.notes = notes || 'Not found at expected shelf position during picking';
    } else {
      if (scannedCode && item.document?.documentNumber) {
        const cleanScan = scannedCode.trim().toLowerCase();
        const docNum = item.document.documentNumber.toLowerCase();
        const qrId = item.document._id.toString().toLowerCase();
        if (!cleanScan.includes(docNum) && cleanScan !== qrId) {
          return sendError(res, `Scanned code "${scannedCode}" does not match expected binder ${item.document.documentNumber}`, 400);
        }
      }
      item.pickStatus = 'Picked';
      item.pickedAt = new Date();
      if (notes) item.notes = notes;
    }

    if (list.status === 'Draft') list.status = 'Picking';
    await list.save();

    return sendSuccess(res, 'Pick list item updated', list);
  } catch (error) {
    next(error);
  }
};

export const handToAuditor = async (req, res, next) => {
  try {
    const { password, auditorSignatureName, remarks = '' } = req.body;
    const list = await RetrievalList.findById(req.params.id).populate('items.document');
    if (!list) return sendError(res, 'Retrieval list not found', 404);

    if (password) {
      const fullUser = await User.findById(req.user._id).select('+password');
      const isValid = fullUser && (await bcrypt.compare(password, fullUser.password));
      if (!isValid) return sendError(res, 'Invalid password for 21 CFR Part 11 handoff attestation', 401);
    }

    const pickedItems = list.items.filter((i) => i.pickStatus === 'Picked' && i.document);
    if (pickedItems.length === 0) {
      return sendError(res, 'Pick at least one binder before handing off to the auditor', 400);
    }

    for (const item of pickedItems) {
      item.pickStatus = 'With Auditor';
      await Document.findByIdAndUpdate(item.document._id, {
        physicalStatus: 'With Auditor',
        currentHolder: req.user._id
      });
    }

    list.status = 'With Auditor';
    list.handedToAuditorAt = new Date();
    list.auditorSignature = {
      signedBy: auditorSignatureName?.trim() || `${list.auditorName} (Witnessed by ${req.user.name})`,
      signedAt: new Date(),
      remarks
    };

    await list.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.RETRIEVAL,
      entity: 'RetrievalList',
      entityId: list._id,
      details: `Handed ${pickedItems.length} physical binder(s) from ${list.listNumber} to auditor ${list.auditorName}. Audit timer started.`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Binders handed off to auditor and live timer started', list);
  } catch (error) {
    next(error);
  }
};

export const scanReturnItem = async (req, res, next) => {
  try {
    const { itemId, returnLocationId, confirmMove = false, reason = '' } = req.body;
    const list = await RetrievalList.findById(req.params.id);
    if (!list) return sendError(res, 'Retrieval list not found', 404);

    const item = list.items.id(itemId);
    if (!item || !item.document) return sendError(res, 'Returnable item not found', 404);

    const doc = await Document.findById(item.document).populate('storageLocation');
    if (!doc) return sendError(res, 'Linked document not found', 404);

    const expectedLocId = doc.storageLocation?._id?.toString();
    let relocated = false;
    let returnLocCode = doc.positionCode || doc.storageLocation?.code || '';

    if (returnLocationId && expectedLocId && returnLocationId !== expectedLocId) {
      const targetLoc = await StorageLocation.findById(returnLocationId);
      if (!targetLoc) return sendError(res, 'Selected return storage set not found', 404);

      if (!confirmMove) {
        return res.status(409).json({
          success: false,
          wrongSet: true,
          message: `This binder belongs at ${doc.positionCode || doc.storageLocation.code}, not ${targetLoc.code}.`,
          expectedPositionCode: doc.positionCode || doc.storageLocation.code,
          scannedSetCode: targetLoc.code
        });
      }

      const oldLocId = doc.storageLocation._id;
      const oldPos = doc.positionCode;
      if (oldPos) {
        doc.previousPositionCodes = doc.previousPositionCodes || [];
        doc.previousPositionCodes.push(oldPos);
      }

      const slotInfo = await assignNextSlot(targetLoc._id);
      doc.locationHistory = doc.locationHistory || [];
      doc.locationHistory.push({
        fromLocationCode: oldPos,
        toLocationCode: slotInfo.positionCode,
        changedBy: req.user._id,
        changedAt: new Date(),
        reason: reason || `Relocated on return from retrieval ${list.listNumber}`
      });
      doc.storageLocation = targetLoc._id;
      doc.slotPosition = slotInfo.slotPosition;
      doc.positionCode = slotInfo.positionCode;
      doc.isPositionChanged = true;
      returnLocCode = slotInfo.positionCode;
      relocated = true;

      if (oldLocId && oldLocId.toString() !== targetLoc._id.toString()) {
        await renumberSetAfterPermanentRemoval({
          storageLocationId: oldLocId,
          removedSlot: doc.slotPosition,
          triggerReason: `Relocated during retrieval return ${list.listNumber}`,
          actor: req.user
        });
      }
    }

    doc.physicalStatus = 'Stored';
    doc.currentHolder = null;
    doc.lastReturnedBy = req.user._id;
    await doc.save();

    item.pickStatus = 'Returned';
    item.returnedAt = new Date();
    item.returnLocationCode = returnLocCode;
    item.wrongSetFlag = relocated;
    list.status = 'Returning';
    await list.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.RETRIEVAL,
      entity: 'RetrievalList',
      entityId: list._id,
      details: `Returned ${doc.documentNumber} from retrieval ${list.listNumber} to ${returnLocCode}.`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Document scanned back into storage', list);
  } catch (error) {
    next(error);
  }
};

export const closeRetrievalList = async (req, res, next) => {
  try {
    const list = await RetrievalList.findById(req.params.id).populate('items.document', 'documentNumber title');
    if (!list) return sendError(res, 'Retrieval list not found', 404);

    const unreturned = list.items.filter((i) => ['Picked', 'With Auditor'].includes(i.pickStatus));
    if (unreturned.length > 0) {
      return sendError(
        res,
        `Cannot close retrieval list: ${unreturned.length} binder(s) are still unreturned (${unreturned.map((u) => u.document?.documentNumber || u.requestedQuery).join(', ')}). Scan all binders back first.`,
        400
      );
    }

    list.status = 'Closed';
    list.closedAt = new Date();
    await list.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.RETRIEVAL,
      entity: 'RetrievalList',
      entityId: list._id,
      details: `Closed audit retrieval list ${list.listNumber} with 100% physical reconciliation.`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Retrieval list verified and closed', list);
  } catch (error) {
    next(error);
  }
};

export const getDigitalAuditPack = async (req, res, next) => {
  try {
    const list = await RetrievalList.findById(req.params.id)
      .populate('requestedBy', 'name email role')
      .populate({
        path: 'items.document',
        populate: { path: 'storageLocation currentCustodian', select: 'code building room name' }
      });

    if (!list) return sendError(res, 'Retrieval list not found', 404);

    const matchedDocs = list.items
      .filter((i) => i.document)
      .map((i) => ({
        documentNumber: i.document.documentNumber,
        title: i.document.title,
        version: i.document.version,
        department: i.document.department,
        batchNumber: i.document.batchNumber,
        positionCode: i.document.positionCode || i.positionCode,
        fileUrl: i.document.fileUrl,
        pickStatus: i.pickStatus,
        watermark: `AUDIT PACK COPY - ${list.auditorName} (${list.listNumber}) - ${new Date().toISOString()}`
      }));

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.RETRIEVAL,
      entity: 'RetrievalList',
      entityId: list._id,
      details: `Generated Digital Audit Pack for ${list.listNumber} (${matchedDocs.length} watermarked records).`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Digital audit pack ready', {
      listNumber: list.listNumber,
      title: list.title,
      auditorName: list.auditorName,
      inspectionRef: list.inspectionRef,
      generatedAt: new Date(),
      documents: matchedDocs
    });
  } catch (error) {
    next(error);
  }
};
