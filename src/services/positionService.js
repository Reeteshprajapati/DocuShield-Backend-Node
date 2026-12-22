import Document from '../models/Document.js';
import StorageLocation from '../models/StorageLocation.js';
import RelabelTask from '../models/RelabelTask.js';
import SystemSetting from '../models/SystemSetting.js';
import Notification from '../models/Notification.js';
import User from '../models/User.js';
import { ROLES } from '../constants/index.js';

export const buildSetCode = (loc, separator = '-') => {
  if (!loc) return 'A-A1-S1-B';
  if (loc.setCode && separator === '-') return loc.setCode;
  const a = loc.aisle || 'A';
  const rk = (loc.rack || 'A1').replace(/^RK-?/i, '');
  const sec = loc.section || `S${(loc.shelf || '1').replace(/\D/g, '') || '1'}`;
  const bn = (loc.bin || 'B').replace(/^BIN-?/i, '');
  return [a, rk, sec, bn].join(separator);
};

export const buildPositionCode = (loc, slotPos, separator = '-') => {
  const base = buildSetCode(loc, separator);
  return `${base}${separator}${slotPos}`;
};

const getSiteSeparator = async () => {
  try {
    const s = await SystemSetting.findOne({ key: 'global_compliance' }).lean();
    return s?.locationSeparator || '-';
  } catch {
    return '-';
  }
};

const shouldAutoRenumber = async () => {
  try {
    const s = await SystemSetting.findOne({ key: 'global_compliance' }).lean();
    return s ? s.autoRenumberOnPermanentRemoval !== false : true;
  } catch {
    return true;
  }
};

/**
 * Assign the next continuous slot position at the end of a Set (PDF Slide 27)
 */
export const assignNextSlot = async (locationId) => {
  const [loc, docsInSet, sep] = await Promise.all([
    StorageLocation.findById(locationId),
    Document.find({
      storageLocation: locationId,
      destructionStatus: { $ne: 'Destroyed' },
      physicalStatus: { $ne: 'Destroyed' }
    }).select('slotPosition').lean(),
    getSiteSeparator()
  ]);

  if (!loc) return { slotPosition: 1, positionCode: `POS-1` };

  const maxSlot = docsInSet.reduce((max, d) => {
    const pos = Number(d.slotPosition) || 0;
    return pos > max ? pos : max;
  }, 0);

  const nextPos = Math.max(docsInSet.length + 1, maxSlot + 1);
  return {
    slotPosition: nextPos,
    positionCode: buildPositionCode(loc, nextPos, sep)
  };
};

/**
 * Preview which documents shift when inserting at a specific slot position (PDF Slide 27)
 */
export const previewInsertAtPosition = async (locationId, targetPos) => {
  const [loc, docsInSet, sep] = await Promise.all([
    StorageLocation.findById(locationId).lean(),
    Document.find({
      storageLocation: locationId,
      destructionStatus: { $ne: 'Destroyed' },
      physicalStatus: { $ne: 'Destroyed' }
    }).sort({ slotPosition: 1, createdAt: 1 }).lean(),
    getSiteSeparator()
  ]);

  if (!loc) throw new Error('Target storage location not found');
  const posNum = Math.max(1, Number(targetPos) || 1);

  const normalizedDocs = docsInSet.map((d, idx) => ({
    ...d,
    effectiveSlot: Number(d.slotPosition) || idx + 1
  }));

  const shifts = normalizedDocs
    .filter((d) => d.effectiveSlot >= posNum)
    .map((d) => {
      const oldPos = d.effectiveSlot;
      const newPos = oldPos + 1;
      return {
        documentId: d._id,
        documentNumber: d.documentNumber,
        title: d.title,
        oldSlot: oldPos,
        newSlot: newPos,
        oldCode: d.positionCode || buildPositionCode(loc, oldPos, sep),
        newCode: buildPositionCode(loc, newPos, sep)
      };
    });

  return {
    location: loc,
    targetPosition: posNum,
    targetCode: buildPositionCode(loc, posNum, sep),
    shifts
  };
};

const createRelabelTaskForShifts = async ({ loc, shifts, triggerReason, reasonDetails, user, sep }) => {
  if (!shifts || shifts.length === 0) return null;
  const count = await RelabelTask.countDocuments();
  const taskNumber = `RLB-2026-${String(count + 1).padStart(4, '0')}`;

  const task = await RelabelTask.create({
    taskNumber,
    storageLocation: loc._id,
    setCode: buildSetCode(loc, sep),
    triggerReason,
    reasonDetails,
    triggeredBy: user?._id || null,
    status: 'Pending',
    items: shifts.map((s) => ({
      document: s.documentId,
      documentNumber: s.documentNumber,
      title: s.title,
      oldCode: s.oldCode,
      newCode: s.newCode,
      scannedVerified: false
    }))
  });

  // Notify Archivist / Doc Controllers
  const staff = await User.find({
    role: { $in: [ROLES.DOCUMENT_CONTROLLER, ROLES.ARCHIVIST, ROLES.CUSTODIAN, ROLES.ADMIN] }
  }).limit(6);

  for (const member of staff) {
    await Notification.create({
      recipient: member._id,
      title: `Re-label Task ${taskNumber}: ${buildSetCode(loc, sep)}`,
      message: `${shifts.length} document position(s) shifted (${triggerReason}). Print new labels & scan to verify.`,
      type: 'warning',
      link: '/physical/relabel-tasks'
    });
  }

  return task;
};

/**
 * Insert a document at an exact slot position and shift downstream slots atomically
 */
export const insertAtPosition = async ({ documentId, locationId, targetPos, user, reason = 'Inserted at position' }) => {
  const preview = await previewInsertAtPosition(locationId, targetPos);
  const { loc, shifts } = { loc: preview.location, shifts: preview.shifts };
  const sep = await getSiteSeparator();

  const doc = await Document.findById(documentId).populate('storageLocation');
  if (!doc) throw new Error('Document not found');

  if (loc.currentOccupancy >= loc.capacity && String(doc.storageLocation?._id || doc.storageLocation) !== String(locationId)) {
    throw new Error(`Set ${buildSetCode(loc, sep)} is already full (${loc.capacity}/${loc.capacity})`);
  }

  const oldLocId = doc.storageLocation?._id || doc.storageLocation;
  const oldRemovedPos = doc.slotPosition;
  const prevDocCode = doc.positionCode || doc.storageLocation?.code || 'Unassigned';

  // Shift downstream documents in reverse order
  for (const s of [...shifts].reverse()) {
    await Document.findByIdAndUpdate(s.documentId, {
      $set: {
        slotPosition: s.newSlot,
        positionCode: s.newCode,
        isPositionChanged: true
      },
      $addToSet: { previousPositionCodes: s.oldCode },
      $push: {
        locationHistory: {
          oldCode: s.oldCode,
          newCode: s.newCode,
          reason: `Auto-shifted due to insert at ${preview.targetCode}: ${reason}`,
          changedBy: user?._id || null,
          changedByName: user?.name || 'System'
        }
      }
    });
  }

  // Place target document at targetPos
  doc.storageLocation = locationId;
  doc.slotPosition = preview.targetPosition;
  doc.positionCode = preview.targetCode;
  if (prevDocCode && prevDocCode !== preview.targetCode) {
    if (!doc.previousPositionCodes.includes(prevDocCode)) {
      doc.previousPositionCodes.push(prevDocCode);
    }
    doc.locationHistory.push({
      oldCode: prevDocCode,
      newCode: preview.targetCode,
      reason,
      changedBy: user?._id || null,
      changedByName: user?.name || 'System'
    });
  }
  await doc.save();

  // Sync occupancy counts & renumber old set if moved from another set
  if (oldLocId && String(oldLocId) !== String(locationId)) {
    const newLocCount = await Document.countDocuments({
      storageLocation: locationId,
      destructionStatus: { $ne: 'Destroyed' }
    });
    await StorageLocation.findByIdAndUpdate(locationId, { $set: { currentOccupancy: newLocCount } });

    if (oldRemovedPos) {
      await renumberSetAfterPermanentRemoval({
        locationId: oldLocId,
        removedSlotPosition: oldRemovedPos,
        triggerReason: 'Permanent Removal',
        reasonDetails: `Moved ${doc.documentNumber} to ${preview.targetCode}`,
        user
      });
    }
  } else {
    const newLocCount = await Document.countDocuments({
      storageLocation: locationId,
      destructionStatus: { $ne: 'Destroyed' }
    });
    await StorageLocation.findByIdAndUpdate(locationId, { $set: { currentOccupancy: newLocCount } });
  }

  const relabelTask = await createRelabelTaskForShifts({
    loc,
    shifts,
    triggerReason: 'Insert at Position',
    reasonDetails: `Inserted ${doc.documentNumber} at position ${preview.targetPosition}`,
    user,
    sep
  });

  return { doc, shifts, relabelTask };
};

/**
 * Atomic renumbering on permanent removal (Destroy, Move, Archive, Transfer off-site)
 */
export const renumberSetAfterPermanentRemoval = async ({
  locationId,
  removedSlotPosition,
  triggerReason = 'Permanent Removal',
  reasonDetails = '',
  user = null
}) => {
  if (!locationId) return { shifts: [], relabelTask: null };

  const loc = await StorageLocation.findById(locationId);
  if (!loc) return { shifts: [], relabelTask: null };

  const activeDocs = await Document.find({
    storageLocation: locationId,
    destructionStatus: { $ne: 'Destroyed' },
    physicalStatus: { $ne: 'Destroyed' }
  }).sort({ slotPosition: 1, createdAt: 1 });

  // Sync location real occupancy
  loc.currentOccupancy = activeDocs.length;
  await loc.save();

  const autoEnabled = await shouldAutoRenumber();
  if (!autoEnabled || !removedSlotPosition) {
    return { shifts: [], relabelTask: null };
  }

  const sep = await getSiteSeparator();
  const shifts = [];
  let nextSlot = 1;

  for (const d of activeDocs) {
    const oldPos = Number(d.slotPosition) || nextSlot;
    if (oldPos !== nextSlot && oldPos > Number(removedSlotPosition)) {
      const oldCode = d.positionCode || buildPositionCode(loc, oldPos, sep);
      const newCode = buildPositionCode(loc, nextSlot, sep);

      shifts.push({
        documentId: d._id,
        documentNumber: d.documentNumber,
        title: d.title,
        oldSlot: oldPos,
        newSlot: nextSlot,
        oldCode,
        newCode
      });

      d.slotPosition = nextSlot;
      d.positionCode = newCode;
      d.isPositionChanged = true;
      if (!d.previousPositionCodes.includes(oldCode)) {
        d.previousPositionCodes.push(oldCode);
      }
      d.locationHistory.push({
        oldCode,
        newCode,
        reason: reasonDetails || `Automatic gap closure (${triggerReason})`,
        changedBy: user?._id || null,
        changedByName: user?.name || 'System'
      });
      await d.save();
    } else if (!d.slotPosition || !d.positionCode) {
      d.slotPosition = nextSlot;
      d.positionCode = buildPositionCode(loc, nextSlot, sep);
      await d.save();
    }
    nextSlot += 1;
  }

  const relabelTask = await createRelabelTaskForShifts({
    loc,
    shifts,
    triggerReason,
    reasonDetails,
    user,
    sep
  });

  return { shifts, relabelTask };
};
