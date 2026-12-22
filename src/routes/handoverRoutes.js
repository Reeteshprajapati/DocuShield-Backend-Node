import express from 'express';
import {
  getHandovers,
  createHandover,
  createEmployeeExitHandover,
  acceptHandover,
  rejectHandover
} from '../controllers/handoverController.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { ROLES } from '../constants/index.js';

const router = express.Router();

router.use(authenticate);

router.get('/', getHandovers);
router.post('/', createHandover);
router.post('/employee-exit', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER, ROLES.DOCUMENT_CONTROLLER), createEmployeeExitHandover);
router.post('/:id/accept', acceptHandover);
router.post('/:id/reject', rejectHandover);

export default router;
