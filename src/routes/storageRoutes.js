import express from 'express';
import {
  getStorageLocations,
  getStorageHierarchy,
  getLocationById,
  moveDocument,
  generateLocationsWizard,
  deleteStorageLocation,
  getSmartRecommendations,
  previewInsertPosition,
  insertDocumentAtPosition,
  getRelabelTasks,
  scanRelabelItem,
  reportDocumentMissing
} from '../controllers/storageController.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { ROLES } from '../constants/index.js';

const router = express.Router();

router.use(authenticate);

router.get('/locations', getStorageLocations);
router.get('/hierarchy', getStorageHierarchy);
router.get('/recommend', getSmartRecommendations);
router.get('/locations/:id', getLocationById);

router.post('/generate', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER), generateLocationsWizard);
router.delete('/locations/:id', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER), deleteStorageLocation);
router.post('/move-document', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER, ROLES.ARCHIVIST), moveDocument);

router.post('/preview-insert', requireRole(ROLES.ADMIN, ROLES.DOCUMENT_CONTROLLER, ROLES.ARCHIVIST), previewInsertPosition);
router.post('/insert-at-position', requireRole(ROLES.ADMIN, ROLES.DOCUMENT_CONTROLLER, ROLES.ARCHIVIST), insertDocumentAtPosition);

router.get('/relabel-tasks', getRelabelTasks);
router.post('/relabel-tasks/:id/scan-item', requireRole(ROLES.ADMIN, ROLES.DOCUMENT_CONTROLLER, ROLES.ARCHIVIST, ROLES.CUSTODIAN), scanRelabelItem);
router.post('/report-missing', reportDocumentMissing);

export default router;
