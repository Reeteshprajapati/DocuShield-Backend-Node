import express from 'express';
import { getAuditLogs, verifyAuditTrailIntegrity } from '../controllers/auditLogController.js';
import { authenticate } from '../middleware/auth.js';

const router = express.Router();

router.use(authenticate);
router.get('/', getAuditLogs);
router.get('/verify-integrity', verifyAuditTrailIntegrity);

export default router;

