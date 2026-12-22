import express from 'express';
import {
  getMasterDataOverview,
  createDepartment,
  updateDepartment,
  createDocumentType,
  updateDocumentType,
  createStorageLocation,
  createClassificationRule,
  updateClassificationRule,
  deleteClassificationRule,
  testClassificationRuleHandler,
  createBatchCategory,
  updateBatchCategory,
  createProduct,
  updateProduct,
  createBuildingRoom,
  updateBuildingRoom
} from '../controllers/masterDataController.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { ROLES } from '../constants/index.js';

const router = express.Router();

router.use(authenticate);

router.get('/', getMasterDataOverview);

router.post('/departments', requireRole(ROLES.ADMIN, ROLES.QA), createDepartment);
router.put('/departments/:id', requireRole(ROLES.ADMIN, ROLES.QA), updateDepartment);

router.post('/document-types', requireRole(ROLES.ADMIN, ROLES.QA), createDocumentType);
router.put('/document-types/:id', requireRole(ROLES.ADMIN, ROLES.QA), updateDocumentType);

router.post('/locations', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER), createStorageLocation);

router.post('/classification-rules', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER), createClassificationRule);
router.put('/classification-rules/:id', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER), updateClassificationRule);
router.delete('/classification-rules/:id', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER), deleteClassificationRule);
router.post('/classification-rules/test', testClassificationRuleHandler);

router.post('/batch-categories', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER), createBatchCategory);
router.put('/batch-categories/:id', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER), updateBatchCategory);

router.post('/products', requireRole(ROLES.ADMIN, ROLES.QA), createProduct);
router.put('/products/:id', requireRole(ROLES.ADMIN, ROLES.QA), updateProduct);

router.post('/buildings-rooms', requireRole(ROLES.ADMIN, ROLES.QA), createBuildingRoom);
router.put('/buildings-rooms/:id', requireRole(ROLES.ADMIN, ROLES.QA), updateBuildingRoom);

export default router;
