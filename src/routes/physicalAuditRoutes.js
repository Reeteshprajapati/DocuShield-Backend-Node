import express from 'express';
import {
  getAudits,
  getAuditById,
  createAudit,
  verifyAuditItem,
  logUnexpectedItem,
  applyCorrectiveAction,
  completeAudit
} from '../controllers/physicalAuditController.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { ROLES } from '../constants/index.js';

const router = express.Router();

router.use(authenticate);

router.get('/', getAudits);
router.post('/', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER), createAudit);
router.get('/:id', getAuditById);
router.put('/:id/verify-item', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER, ROLES.ARCHIVIST), verifyAuditItem);
router.post('/:id/unexpected', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER, ROLES.ARCHIVIST), logUnexpectedItem);
router.post('/:id/corrective-action', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER), applyCorrectiveAction);
router.post('/:id/complete', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER), completeAudit);

export default router;

