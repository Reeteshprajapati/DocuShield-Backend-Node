import mongoose from 'mongoose';
import crypto from 'crypto';
import AuditLog from '../models/AuditLog.js';

export const computeAuditEntryHash = ({ sequenceNumber, prevHash, timestamp, action, entity, entityId, userName, details }) => {
  const payload = [
    sequenceNumber,
    prevHash || 'GENESIS',
    new Date(timestamp).toISOString(),
    action || '',
    entity || '',
    entityId || '',
    userName || '',
    details || ''
  ].join('|');
  return crypto.createHash('sha256').update(payload).digest('hex');
};

export const logAuditEvent = async ({
  user = null,
  userName = 'System',
  userRole = 'System',
  action,
  entity,
  entityId = '',
  documentId = null,
  documentNumber = '',
  documentIds = [],
  details,
  previousValue = null,
  newValue = null,
  reason = '',
  signature = null,
  metadata = {},
  ipAddress = '127.0.0.1'
}) => {
  try {
    const latest = await AuditLog.findOne().sort({ sequenceNumber: -1, timestamp: -1 }).lean();
    const sequenceNumber = (latest?.sequenceNumber || 0) + 1;
    const prevHash = latest?.hash || 'GENESIS';
    const ts = new Date();
    const actorName = user?.name || userName;
    const actorRole = user?.role || userRole;
    const eid = String(entityId);

    const rawDocId = documentId || metadata?.documentId || (entity === 'Document' ? entityId : null);
    const resolvedDocId = rawDocId && mongoose.Types.ObjectId.isValid(String(rawDocId)) ? rawDocId : null;
    const resolvedDocNumber = documentNumber || metadata?.documentNumber || '';
    const rawDocIds = (Array.isArray(documentIds) && documentIds.length > 0 ? documentIds : metadata?.documentIds) || [];
    const resolvedDocIds = rawDocIds.filter((idVal) => mongoose.Types.ObjectId.isValid(String(idVal)));

    const hash = computeAuditEntryHash({
      sequenceNumber,
      prevHash,
      timestamp: ts,
      action,
      entity,
      entityId: eid,
      userName: actorName,
      details
    });

    const entry = new AuditLog({
      user: user?._id || user || null,
      userName: actorName,
      userRole: actorRole,
      action,
      entity,
      entityId: eid,
      documentId: resolvedDocId,
      documentNumber: resolvedDocNumber,
      documentIds: resolvedDocIds,
      details,
      previousValue,
      newValue,
      reason,
      signature: signature || {
        signerName: actorName,
        signerRole: actorRole,
        meaning: action,
        signedAt: ts
      },
      metadata,
      ipAddress,
      sequenceNumber,
      prevHash,
      hash,
      timestamp: ts
    });
    await entry.save();
    return entry;
  } catch (error) {
    console.error('[Audit Log Error] Failed to write audit trail:', error.message);
    return null;
  }
};

export const verifyAuditChain = async () => {
  const logs = await AuditLog.find({ sequenceNumber: { $gt: 0 } })
    .sort({ sequenceNumber: 1, timestamp: 1 })
    .lean();

  let expectedPrevHash = 'GENESIS';
  for (const log of logs) {
    if (log.prevHash !== expectedPrevHash) {
      return {
        intact: false,
        totalChecked: logs.length,
        latestHash: logs[logs.length - 1]?.hash || null,
        brokenAt: { sequenceNumber: log.sequenceNumber, reason: 'Previous hash link mismatch' }
      };
    }
    const recomputed = computeAuditEntryHash({
      sequenceNumber: log.sequenceNumber,
      prevHash: log.prevHash,
      timestamp: log.timestamp,
      action: log.action,
      entity: log.entity,
      entityId: log.entityId,
      userName: log.userName,
      details: log.details
    });
    if (log.hash !== recomputed) {
      return {
        intact: false,
        totalChecked: logs.length,
        latestHash: logs[logs.length - 1]?.hash || null,
        brokenAt: { sequenceNumber: log.sequenceNumber, reason: 'Payload SHA-256 digest mismatch' }
      };
    }
    expectedPrevHash = log.hash;
  }

  return {
    intact: true,
    totalChecked: logs.length,
    latestHash: logs[logs.length - 1]?.hash || 'GENESIS',
    brokenAt: null
  };
};
