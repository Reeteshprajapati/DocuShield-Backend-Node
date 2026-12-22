import express from 'express';
import {
  getRetrievalLists,
  getRetrievalListById,
  createRetrievalList,
  scanPickItem,
  handToAuditor,
  scanReturnItem,
  closeRetrievalList,
  getDigitalAuditPack
} from '../controllers/retrievalController.js';
import { authenticate } from '../middleware/auth.js';

const router = express.Router();

router.use(authenticate);

router.get('/', getRetrievalLists);
router.get('/:id', getRetrievalListById);
router.post('/', createRetrievalList);
router.post('/:id/pick', scanPickItem);
router.post('/:id/handover', handToAuditor);
router.post('/:id/return', scanReturnItem);
router.post('/:id/close', closeRetrievalList);
router.get('/:id/audit-pack', getDigitalAuditPack);

export default router;
