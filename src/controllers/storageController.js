import StorageLocation from '../models/StorageLocation.js';
import Document from '../models/Document.js';
import RelabelTask from '../models/RelabelTask.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { logAuditEvent } from '../services/auditService.js';
import { AUDIT_ACTIONS, PHYSICAL_STATUSES } from '../constants/index.js';
import {
  buildPositionCode,
  buildSetCode,
  insertAtPosition,
  previewInsertAtPosition,
  renumberSetAfterPermanentRemoval
} from '../services/positionService.js';
import { recommendStorageLocationsTop3 } from '../services/storageRecommendationService.js';

export const getStorageLocations = async (req, res, next) => {
  try {
    const { building, area, department, status, search } = req.query;
    const filter = {};
    if (building) filter.building = building;
    if (area) filter.area = area;
    if (department) filter.department = department;
    if (status) filter.status = status;
    if (search) {
      filter.$or = [
        { code: new RegExp(search, 'i') },
        { setCode: new RegExp(search, 'i') },
        { building: new RegExp(search, 'i') },
        { area: new RegExp(search, 'i') },
        { room: new RegExp(search, 'i') },
        { aisle: new RegExp(search, 'i') },
        { rack: new RegExp(search, 'i') },
        { bin: new RegExp(search, 'i') }
      ];
    }

    const locations = await StorageLocation.find(filter)
      .sort({ building: 1, area: 1, aisle: 1, rack: 1, section: 1, bin: 1 })
      .lean();

    const docs = await Document.find({ destructionStatus: { $ne: 'Destroyed' } })
      .select('storageLocation documentType status physicalStatus destructionStatus slotPosition positionCode')
      .lean();

    const docsMap = {};
    docs.forEach((d) => {
      const k = String(d.storageLocation || '');
      if (!docsMap[k]) docsMap[k] = [];
      docsMap[k].push(d);
    });

    const synchronizedLocations = locations.map((loc) => {
      const list = docsMap[String(loc._id)] || [];
      const realOccupancy = list.length;
      const cap = loc.capacity || 25;
      const fillPercent = Math.round((realOccupancy / cap) * 100);
      return {
        ...loc,
        setCode: buildSetCode(loc),
        currentOccupancy: realOccupancy,
        fillPercent,
        checkedOutCount: list.filter((d) => d.physicalStatus === 'Checked Out' || d.physicalStatus === 'With Auditor').length,
        dueDestructionCount: list.filter((d) => ['Due Soon', 'Queued', 'Awaiting Verification'].includes(d.destructionStatus)).length,
        dominantType: list[0]?.documentType || 'Mixed'
      };
    });

    return sendSuccess(res, 'Storage locations retrieved', synchronizedLocations);
  } catch (error) {
    next(error);
  }
};

/**
 * 7-Level Hierarchical Tree: Building -> Room -> Aisle -> Rack -> Section -> Set (PDF Slide 26 & 30)
 */
export const getStorageHierarchy = async (req, res, next) => {
  try {
    const locations = await StorageLocation.find().sort({ building: 1, room: 1, aisle: 1, rack: 1, section: 1, bin: 1 }).lean();

    const counts = await Document.aggregate([
      { $match: { destructionStatus: { $ne: 'Destroyed' } } },
      { $group: { _id: '$storageLocation', count: { $sum: 1 } } }
    ]);
    const countMap = {};
    counts.forEach((c) => {
      if (c._id) countMap[String(c._id)] = c.count;
    });

    const tree = {};
    locations.forEach((loc) => {
      const b = loc.building || 'Plant-1';
      const r = loc.area || `Room ${loc.room}`;
      const a = loc.aisle || 'A';
      const rk = loc.rack || 'R-01';
      const sec = loc.section || `S${(loc.shelf || '1').replace(/\D/g, '') || '1'}`;

      if (!tree[b]) tree[b] = {};
      if (!tree[b][r]) tree[b][r] = {};
      if (!tree[b][r][a]) tree[b][r][a] = {};
      if (!tree[b][r][a][rk]) tree[b][r][a][rk] = {};
      if (!tree[b][r][a][rk][sec]) tree[b][r][a][rk][sec] = [];

      const realOccupancy = countMap[String(loc._id)] || 0;
      tree[b][r][a][rk][sec].push({
        id: loc._id,
        _id: loc._id,
        code: loc.code,
        setCode: buildSetCode(loc),
        room: loc.room,
        aisle: a,
        rack: rk,
        section: sec,
        shelf: loc.shelf,
        bin: loc.bin,
        capacity: loc.capacity,
        currentOccupancy: realOccupancy,
        fillPercent: Math.round((realOccupancy / (loc.capacity || 25)) * 100),
        status: loc.status,
        department: loc.department
      });
    });

    return sendSuccess(res, 'Storage hierarchy retrieved', tree);
  } catch (error) {
    next(error);
  }
};

export const getLocationById = async (req, res, next) => {
  try {
    const location = await StorageLocation.findById(req.params.id).lean();
    if (!location) {
      return sendError(res, 'Storage location not found', 404);
    }

    const storedDocuments = await Document.find({
      storageLocation: location._id,
      destructionStatus: { $ne: 'Destroyed' }
    })
      .populate('currentCustodian', 'name email department phone')
      .populate('currentHolder', 'name email department')
      .select('documentNumber title version documentType status physicalStatus destructionStatus currentCustodian currentHolder slotPosition positionCode boxNumber fileNumber effectiveDate lastReturnedBy')
      .sort({ slotPosition: 1, createdAt: 1 })
      .lean();

    const capacity = location.capacity || 25;
    const setCode = buildSetCode(location);

    // Build slot grid 1..capacity (PDF Slide 28 & 30)
    const slots = [];
    const slotMap = {};
    storedDocuments.forEach((doc, idx) => {
      const pos = Number(doc.slotPosition) || idx + 1;
      slotMap[pos] = {
        ...doc,
        slotPosition: pos,
        positionCode: doc.positionCode || `${setCode}-${pos}`
      };
    });

    for (let pos = 1; pos <= capacity; pos++) {
      const doc = slotMap[pos] || null;
      slots.push({
        slotNumber: pos,
        positionCode: `${setCode}-${pos}`,
        occupied: Boolean(doc),
        isOut: Boolean(doc && ['Checked Out', 'With Auditor', 'In Transit'].includes(doc.physicalStatus)),
        document: doc
      });
    }

    location.currentOccupancy = storedDocuments.length;
    location.setCode = setCode;

    return sendSuccess(res, 'Location details retrieved', {
      location,
      storedDocuments: Object.values(slotMap),
      slots,
      occupancyCount: storedDocuments.length
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Location Generator Wizard (PDF Slide 26): preview & bulk generate Aisle -> Rack -> Section -> Set
 */
export const generateLocationsWizard = async (req, res, next) => {
  try {
    const {
      building = 'Plant-2',
      area = 'Archive Room 1',
      room = '301',
      aisleStart = 'A',
      aisleEnd = 'B',
      racksPerAisle = 2,
      sectionsPerRack = 2,
      setsPerSection = 3,
      defaultCapacity = 19,
      department = 'Quality Assurance',
      storageClass = 'Archive',
      previewOnly = false
    } = req.body;

    const startCode = aisleStart.toUpperCase().charCodeAt(0);
    const endCode = aisleEnd.toUpperCase().charCodeAt(0);
    if (startCode > endCode || endCode - startCode > 10) {
      return sendError(res, 'Aisle range must be valid (max 10 aisles per batch)', 400);
    }

    const generated = [];
    for (let c = startCode; c <= endCode; c++) {
      const aisle = String.fromCharCode(c);
      for (let r = 1; r <= Number(racksPerAisle); r++) {
        const rack = `${aisle}${r}`;
        for (let s = 1; s <= Number(sectionsPerRack); s++) {
          const section = `S${s}`;
          for (let b = 0; b < Number(setsPerSection); b++) {
            const binLetter = String.fromCharCode(65 + b); // A, B, C...
            const setCode = `${aisle}-${rack}-${section}-${binLetter}`;
            const code = `${building.toUpperCase().replace(/\s+/g, '')}/${room}/${setCode}`;
            generated.push({
              building,
              area,
              room,
              aisle,
              rack,
              section,
              shelf: `0${s}`,
              bin: binLetter,
              setCode,
              code,
              capacity: Number(defaultCapacity) || 19,
              currentOccupancy: 0,
              department,
              storageClass,
              remarks: `${building} › ${area} › ${setCode}`
            });
          }
        }
      }
    }

    if (previewOnly) {
      return sendSuccess(res, `Previewing ${generated.length} generated Set coordinates`, {
        count: generated.length,
        preview: generated
      });
    }

    let createdCount = 0;
    for (const item of generated) {
      const exists = await StorageLocation.findOne({ code: item.code });
      if (!exists) {
        await StorageLocation.create(item);
        createdCount++;
      }
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'StorageLocation',
      details: `Generated ${createdCount} hierarchical Set coordinates in ${building} › ${area} (Aisles ${aisleStart}-${aisleEnd})`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, `Created ${createdCount} new storage sets (${generated.length - createdCount} already existed)`, {
      createdCount,
      totalGenerated: generated.length
    }, 201);
  } catch (error) {
    next(error);
  }
};

/**
 * Tree Editor Delete: only empty locations can be deleted (PDF Slide 26)
 */
export const deleteStorageLocation = async (req, res, next) => {
  try {
    const loc = await StorageLocation.findById(req.params.id);
    if (!loc) return sendError(res, 'Storage location not found', 404);

    const docCount = await Document.countDocuments({
      storageLocation: loc._id,
      destructionStatus: { $ne: 'Destroyed' }
    });

    if (docCount > 0) {
      return sendError(res, `Cannot delete set ${buildSetCode(loc)}: ${docCount} active document(s) are still stored here.`, 400);
    }

    await StorageLocation.findByIdAndDelete(loc._id);

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'StorageLocation',
      entityId: loc._id,
      details: `Deleted empty storage set ${loc.code}`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Empty storage location removed', { id: loc._id });
  } catch (error) {
    next(error);
  }
};

export const getSmartRecommendations = async (req, res, next) => {
  try {
    const { documentType = '', department = '', product = '', batchCategory = '', year = '' } = req.query;
    const result = await recommendStorageLocationsTop3({ documentType, department, product, batchCategory, year });
    return sendSuccess(res, 'Smart storage recommendations computed', result);
  } catch (error) {
    next(error);
  }
};

export const previewInsertPosition = async (req, res, next) => {
  try {
    const { locationId, targetPosition } = req.body;
    const preview = await previewInsertAtPosition(locationId, targetPosition);
    return sendSuccess(res, 'Insert position shift preview generated', preview);
  } catch (error) {
    next(error);
  }
};

export const insertDocumentAtPosition = async (req, res, next) => {
  try {
    const { documentId, locationId, targetPosition, reason = 'Inserted at specific physical position' } = req.body;
    if (!documentId || !locationId || !targetPosition) {
      return sendError(res, 'documentId, locationId, and targetPosition are required', 400);
    }

    const result = await insertAtPosition({
      documentId,
      locationId,
      targetPos: targetPosition,
      user: req.user,
      reason
    });

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.RELABEL,
      entity: 'Document',
      entityId: documentId,
      details: `Inserted document ${result.doc.documentNumber} at ${result.doc.positionCode} (${result.shifts.length} downstream slot(s) shifted).`,
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Document inserted and downstream positions renumbered', result);
  } catch (error) {
    next(error);
  }
};

export const getRelabelTasks = async (req, res, next) => {
  try {
    const { status } = req.query;
    const filter = status ? { status } : {};
    const tasks = await RelabelTask.find(filter)
      .populate('storageLocation', 'code building area setCode')
      .populate('triggeredBy', 'name email')
      .sort({ createdAt: -1 });
    return sendSuccess(res, 'Re-label tasks retrieved', tasks);
  } catch (error) {
    next(error);
  }
};

export const scanRelabelItem = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { documentId, qrPayload = '' } = req.body;

    const task = await RelabelTask.findById(id);
    if (!task) return sendError(res, 'Re-label task not found', 404);

    let matched = false;
    for (const item of task.items) {
      if (
        (documentId && String(item.document) === String(documentId)) ||
        (qrPayload && (qrPayload.includes(item.documentNumber) || qrPayload.includes(String(item.document))))
      ) {
        item.scannedVerified = true;
        item.scannedAt = new Date();
        item.scannedBy = req.user._id;
        matched = true;

        await Document.findByIdAndUpdate(item.document, { $set: { isPositionChanged: false } });
      }
    }

    if (!matched) {
      return sendError(res, 'Scanned document does not match any pending item in this re-label task', 400);
    }

    const allDone = task.items.every((i) => i.scannedVerified);
    task.status = allDone ? 'Completed' : 'In Progress';
    if (allDone) task.completedAt = new Date();
    await task.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.RELABEL,
      entity: 'RelabelTask',
      entityId: task._id,
      details: `Verified re-labeled physical binder scan for task ${task.taskNumber} (${task.status}).`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, allDone ? 'All labels verified — Re-label task completed' : 'Label scan verified', task);
  } catch (error) {
    next(error);
  }
};

export const reportDocumentMissing = async (req, res, next) => {
  try {
    const { documentId, reason = 'Reported missing during locator scan' } = req.body;
    if (!documentId) return sendError(res, 'Document ID is required', 400);

    const doc = await Document.findById(documentId);
    if (!doc) return sendError(res, 'Document not found', 404);

    const prevStatus = doc.physicalStatus;
    doc.physicalStatus = PHYSICAL_STATUSES.MISSING;
    await doc.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.REPORT_MISSING,
      entity: 'Document',
      entityId: doc._id,
      details: `Reported document ${doc.documentNumber} as MISSING from ${doc.positionCode || 'Vault'}.`,
      previousValue: prevStatus,
      newValue: PHYSICAL_STATUSES.MISSING,
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, `${doc.documentNumber} flagged as Missing`, doc);
  } catch (error) {
    next(error);
  }
};

/**
 * Move document to another physical storage location (with atomic old-set renumbering)
 */
export const moveDocument = async (req, res, next) => {
  try {
    const { documentId, newLocationId, remarks = '' } = req.body;

    if (!documentId || !newLocationId) {
      return sendError(res, 'Document ID and New Location ID are required', 400);
    }

    const [doc, newLoc] = await Promise.all([
      Document.findById(documentId).populate('storageLocation'),
      StorageLocation.findById(newLocationId)
    ]);

    if (!doc) return sendError(res, 'Document not found', 404);
    if (!newLoc) return sendError(res, 'Target storage location not found', 404);

    if (newLoc.currentOccupancy >= newLoc.capacity) {
      return sendError(res, `Target location ${newLoc.code} is at full capacity`, 400);
    }

    const previousLocationCode = doc.positionCode || doc.storageLocation?.code || 'Unknown';
    const oldLocId = doc.storageLocation?._id;
    const oldSlot = doc.slotPosition;

    const existingInNew = await Document.countDocuments({
      storageLocation: newLoc._id,
      destructionStatus: { $ne: 'Destroyed' }
    });
    const newSlot = existingInNew + 1;
    const newPositionCode = buildPositionCode(newLoc, newSlot);

    doc.storageLocation = newLoc._id;
    doc.slotPosition = newSlot;
    doc.positionCode = newPositionCode;
    if (previousLocationCode && previousLocationCode !== newPositionCode) {
      if (!doc.previousPositionCodes.includes(previousLocationCode)) {
        doc.previousPositionCodes.push(previousLocationCode);
      }
      doc.locationHistory.push({
        oldCode: previousLocationCode,
        newCode: newPositionCode,
        reason: remarks || 'Vault relocation / rebalance',
        changedBy: req.user?._id || null,
        changedByName: req.user?.name || 'System'
      });
    }
    await doc.save();

    newLoc.currentOccupancy = newSlot;
    await newLoc.save();

    let relabelTask = null;
    if (oldLocId && String(oldLocId) !== String(newLoc._id)) {
      const renum = await renumberSetAfterPermanentRemoval({
        locationId: oldLocId,
        removedSlotPosition: oldSlot,
        triggerReason: 'Permanent Removal',
        reasonDetails: `Moved ${doc.documentNumber} to ${newPositionCode}`,
        user: req.user
      });
      relabelTask = renum.relabelTask;
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.METADATA_EDIT,
      entity: 'Document',
      entityId: doc._id,
      details: `Moved physical copy of ${doc.documentNumber} from ${previousLocationCode} to ${newPositionCode}.`,
      previousValue: previousLocationCode,
      newValue: newPositionCode,
      reason: remarks || 'Vault location transfer',
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Document moved to new vault location', { doc, relabelTask });
  } catch (error) {
    next(error);
  }
};
