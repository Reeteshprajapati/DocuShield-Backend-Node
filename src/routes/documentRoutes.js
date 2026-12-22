import express from 'express';
import {
  extractDocumentMetadata,
  checkDuplicate,
  createDocument,
  getDocuments,
  getDocumentById,
  updateDocumentMetadata,
  getDocumentQR,
  getDocumentAuditTrail,
  logDocumentAccess,
  aiSearchDocuments,
  recordPeriodicReview,
  authorizeDestruction,
  getDestructionLogs,
  getFolderTree,
  getSavedSearches,
  createSavedSearch,
  deleteSavedSearch,
  purgeSampleDocuments
} from '../controllers/documentController.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { upload } from '../middleware/upload.js';
import { ROLES } from '../constants/index.js';

const router = express.Router();

router.use(authenticate);

// Document upload & extraction pipeline (Step 1 -> Step 2)
router.post('/extract', upload.single('file'), extractDocumentMetadata);
router.post('/check-duplicate', checkDuplicate);

// Repository Folder Tree & Saved Searches (PDF Slides 17 & 18)
router.get('/folder-tree', getFolderTree);
router.get('/saved-searches', getSavedSearches);
router.post('/saved-searches', createSavedSearch);
router.delete('/saved-searches/:id', deleteSavedSearch);

// Document CRUD & Listing
router.post('/ai-search', aiSearchDocuments);
router.get('/ai-search', aiSearchDocuments);
router.get('/destruction-logs', getDestructionLogs);
router.post('/', createDocument);
router.post('/purge-samples', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER, ROLES.DOCUMENT_CONTROLLER), purgeSampleDocuments);
router.get('/', getDocuments);
router.get('/:id', getDocumentById);
router.get('/:id/audit-trail', getDocumentAuditTrail);
router.post('/:id/log-access', logDocumentAccess);
router.put('/:id/metadata', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER), updateDocumentMetadata);
router.post('/:id/periodic-review', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER, ROLES.CUSTODIAN), recordPeriodicReview);
router.post('/:id/destruction', requireRole(ROLES.ADMIN, ROLES.QA, ROLES.DOCUMENT_CONTROLLER), authorizeDestruction);
router.get('/:id/qr', getDocumentQR);

export default router;

