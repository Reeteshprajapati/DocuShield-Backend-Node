import express from 'express';
import {
  getControlledCopies,
  issueControlledCopy,
  recallControlledCopy,
  getRelatedAndDiff,
  getRetentionRules,
  upsertRetentionRule,
  overrideRetentionDate,
  getDestructionBuckets,
  requestDestructionAction,
  approveDestructionRequest,
  executeDoerDestruction,
  verifyDestruction
} from '../controllers/governanceController.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { ROLES } from '../constants/index.js';

const router = express.Router();

router.use(authenticate);

// Controlled Copy & Watermarking
router.get('/controlled-copies', getControlledCopies);
router.post('/controlled-copies/issue', issueControlledCopy);
router.post('/controlled-copies/:id/recall', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER, ROLES.DOCUMENT_CONTROLLER), recallControlledCopy);

// Version Diff & Related Records
router.get('/documents/:id/diff', getRelatedAndDiff);

// Retention Matrix & Override
router.get('/retention-rules', getRetentionRules);
router.post('/retention-rules', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER), upsertRetentionRule);
router.post('/documents/:id/override-retention', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER), overrideRetentionDate);

// 5-Tab Destruction & 4-Step Doer + Verifier Workflow
router.get('/destruction/buckets', getDestructionBuckets);
router.post('/destruction/request', requestDestructionAction);
router.post('/destruction/:id/approve', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER), approveDestructionRequest);
router.post('/destruction/:id/execute-doer', requireRole(ROLES.ADMIN, ROLES.ARCHIVIST, ROLES.DOCUMENT_CONTROLLER, ROLES.QA, ROLES.QA_MANAGER), executeDoerDestruction);
router.post('/destruction/:id/verify', requireRole(ROLES.ADMIN, ROLES.VERIFIER, ROLES.QA, ROLES.QA_MANAGER), verifyDestruction);

export default router;
