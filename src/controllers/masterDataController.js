import Department from '../models/Department.js';
import DocumentType from '../models/DocumentType.js';
import StorageLocation from '../models/StorageLocation.js';
import User from '../models/User.js';
import ClassificationRule from '../models/ClassificationRule.js';
import BatchCategory from '../models/BatchCategory.js';
import Product from '../models/Product.js';
import BuildingRoom from '../models/BuildingRoom.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { logAuditEvent } from '../services/auditService.js';
import { ensureMasterDefaults } from '../services/masterDefaultsService.js';
import { testClassificationSample } from '../services/classificationService.js';
import { AUDIT_ACTIONS } from '../constants/index.js';

export const getMasterDataOverview = async (req, res, next) => {
  try {
    await ensureMasterDefaults();

    const [
      departments,
      documentTypes,
      locations,
      users,
      classificationRules,
      batchCategories,
      products,
      buildingRooms
    ] = await Promise.all([
      Department.find().populate('defaultCustodian', 'name email role employeeId').sort({ code: 1 }),
      DocumentType.find().sort({ code: 1 }),
      StorageLocation.find().sort({ building: 1, aisle: 1, rack: 1, shelf: 1, bin: 1 }),
      User.find().select('name email role department employeeId designation phone isActive').sort({ name: 1 }),
      ClassificationRule.find().sort({ priority: 1, ruleName: 1 }),
      BatchCategory.find().sort({ name: 1 }),
      Product.find().sort({ name: 1 }),
      BuildingRoom.find().sort({ building: 1, room: 1 })
    ]);

    return sendSuccess(res, 'Master data retrieved', {
      departments,
      documentTypes,
      locations,
      users,
      classificationRules,
      batchCategories,
      products,
      buildingRooms
    });
  } catch (error) {
    next(error);
  }
};

export const createDepartment = async (req, res, next) => {
  try {
    const { name, code, description, headName, defaultCustodian = null, reason = 'Initial department creation' } = req.body;
    if (!name || !code) return sendError(res, 'Name and code are required', 400);

    const dept = new Department({
      name,
      code: code.toUpperCase(),
      description,
      headName,
      defaultCustodian: defaultCustodian || null
    });
    await dept.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'Department',
      entityId: dept._id,
      details: `Added Master Department ${dept.code} - ${dept.name}`,
      newValue: { name: dept.name, code: dept.code, headName: dept.headName },
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    const populated = await Department.findById(dept._id).populate('defaultCustodian', 'name email role employeeId');
    return sendSuccess(res, 'Department created', populated, 201);
  } catch (error) {
    next(error);
  }
};

export const updateDepartment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, code, description, headName, defaultCustodian, isActive, reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return sendError(res, 'Reason for change is mandatory for master data updates (EU Annex 11)', 400);
    }

    const dept = await Department.findById(id);
    if (!dept) return sendError(res, 'Department not found', 404);

    const prev = {
      name: dept.name,
      code: dept.code,
      headName: dept.headName,
      defaultCustodian: dept.defaultCustodian,
      isActive: dept.isActive
    };

    if (name !== undefined) dept.name = name;
    if (code !== undefined) dept.code = code.toUpperCase();
    if (description !== undefined) dept.description = description;
    if (headName !== undefined) dept.headName = headName;
    if (defaultCustodian !== undefined) dept.defaultCustodian = defaultCustodian || null;
    if (isActive !== undefined) dept.isActive = Boolean(isActive);

    await dept.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'Department',
      entityId: dept._id,
      details: `Updated Department ${dept.code} (${dept.name}). Reason: ${reason}`,
      previousValue: prev,
      newValue: {
        name: dept.name,
        code: dept.code,
        headName: dept.headName,
        defaultCustodian: dept.defaultCustodian,
        isActive: dept.isActive
      },
      reason: String(reason).trim(),
      ipAddress: req.ip || '127.0.0.1'
    });

    const populated = await Department.findById(dept._id).populate('defaultCustodian', 'name email role employeeId');
    return sendSuccess(res, 'Department updated', populated);
  } catch (error) {
    next(error);
  }
};

export const createDocumentType = async (req, res, next) => {
  try {
    const { name, code, prefix, retentionYears = 5, reviewIntervalMonths = 12, reason = 'Initial document type creation' } = req.body;
    if (!name || !code || !prefix) return sendError(res, 'Name, code, and prefix are required', 400);

    const docType = new DocumentType({
      name,
      code: code.toUpperCase(),
      prefix: prefix.toUpperCase(),
      retentionYears: Number(retentionYears),
      reviewIntervalMonths: Number(reviewIntervalMonths)
    });
    await docType.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'DocumentType',
      entityId: docType._id,
      details: `Created Document Type ${docType.code} (${docType.name})`,
      newValue: { code: docType.code, prefix: docType.prefix, retentionYears: docType.retentionYears },
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Document Type created', docType, 201);
  } catch (error) {
    next(error);
  }
};

export const updateDocumentType = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, code, prefix, retentionYears, reviewIntervalMonths, requiresPhysicalTracking, reason = 'Document type policy update' } = req.body;
    const docType = await DocumentType.findById(id);
    if (!docType) return sendError(res, 'Document Type not found', 404);

    const prev = {
      name: docType.name,
      code: docType.code,
      retentionYears: docType.retentionYears,
      reviewIntervalMonths: docType.reviewIntervalMonths
    };

    if (name) docType.name = name;
    if (code) docType.code = code.toUpperCase();
    if (prefix) docType.prefix = prefix.toUpperCase();
    if (retentionYears !== undefined) docType.retentionYears = Number(retentionYears);
    if (reviewIntervalMonths !== undefined) docType.reviewIntervalMonths = Number(reviewIntervalMonths);
    if (requiresPhysicalTracking !== undefined) docType.requiresPhysicalTracking = Boolean(requiresPhysicalTracking);

    await docType.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'DocumentType',
      entityId: docType._id,
      details: `Updated Retention & Review policy for Document Type ${docType.code}: Retention ${docType.retentionYears}y, Review ${docType.reviewIntervalMonths}m`,
      previousValue: prev,
      newValue: {
        name: docType.name,
        code: docType.code,
        retentionYears: docType.retentionYears,
        reviewIntervalMonths: docType.reviewIntervalMonths
      },
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Document Type policy updated successfully', docType);
  } catch (error) {
    next(error);
  }
};

export const createStorageLocation = async (req, res, next) => {
  try {
    const { building, area, room, rack, shelf, bin, box = 'BX-01', capacity = 50, department = 'General', remarks = '', reason = 'Storage coordinate registration' } = req.body;
    if (!building || !area || !room || !rack || !shelf || !bin) {
      return sendError(res, 'Building, area, room, rack, shelf, and bin are required', 400);
    }

    const code = `${building}/${area}/R${room}/RK${rack}/SH${shelf}/BIN${bin}`;
    const location = new StorageLocation({
      building,
      area,
      room,
      rack,
      shelf,
      bin,
      box,
      code,
      capacity: Number(capacity) || 50,
      department,
      remarks
    });

    await location.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'StorageLocation',
      entityId: location._id,
      details: `Registered storage location ${location.code} (Capacity: ${location.capacity})`,
      newValue: { code: location.code, capacity: location.capacity, department: location.department },
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Storage location created', location, 201);
  } catch (error) {
    next(error);
  }
};

// ========================================================
// CLASSIFICATION RULES CRUD & LIVE TESTER (PDF Slide 14)
// ========================================================
export const createClassificationRule = async (req, res, next) => {
  try {
    const {
      ruleName,
      prefix = '',
      priority = 10,
      keywords = [],
      documentType,
      categoryLabel = '',
      folderPattern = '{type} / {dept}',
      defaultDepartment = 'Quality Assurance',
      suggestedTags = [],
      reason = 'Added classification rule'
    } = req.body;

    if (!ruleName || !documentType || !folderPattern) {
      return sendError(res, 'Rule name, document type, and folder pattern are required', 400);
    }

    const kwArr = Array.isArray(keywords)
      ? keywords
      : String(keywords).split(',').map((s) => s.trim()).filter(Boolean);

    const tagArr = Array.isArray(suggestedTags)
      ? suggestedTags
      : String(suggestedTags).split(',').map((s) => s.trim()).filter(Boolean);

    const rule = await ClassificationRule.create({
      ruleName: ruleName.trim(),
      prefix: String(prefix).trim().toUpperCase(),
      priority: Number(priority) || 10,
      keywords: kwArr,
      documentType: documentType.trim(),
      categoryLabel: categoryLabel.trim() || ruleName.trim(),
      folderPattern: folderPattern.trim(),
      defaultDepartment: defaultDepartment.trim(),
      suggestedTags: tagArr,
      createdBy: req.user?._id || null
    });

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'ClassificationRule',
      entityId: rule._id,
      details: `Created classification rule "${rule.ruleName}" (${rule.folderPattern})`,
      newValue: { ruleName: rule.ruleName, prefix: rule.prefix, folderPattern: rule.folderPattern, priority: rule.priority },
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Classification rule created', rule, 201);
  } catch (error) {
    next(error);
  }
};

export const updateClassificationRule = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { ruleName, prefix, priority, keywords, documentType, categoryLabel, folderPattern, defaultDepartment, suggestedTags, isActive, reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return sendError(res, 'Reason for change is mandatory when updating classification rules', 400);
    }

    const rule = await ClassificationRule.findById(id);
    if (!rule) return sendError(res, 'Classification rule not found', 404);

    const prev = {
      ruleName: rule.ruleName,
      prefix: rule.prefix,
      priority: rule.priority,
      folderPattern: rule.folderPattern,
      isActive: rule.isActive
    };

    if (ruleName !== undefined) rule.ruleName = ruleName.trim();
    if (prefix !== undefined) rule.prefix = String(prefix).trim().toUpperCase();
    if (priority !== undefined) rule.priority = Number(priority);
    if (keywords !== undefined) {
      rule.keywords = Array.isArray(keywords)
        ? keywords
        : String(keywords).split(',').map((s) => s.trim()).filter(Boolean);
    }
    if (documentType !== undefined) rule.documentType = documentType.trim();
    if (categoryLabel !== undefined) rule.categoryLabel = categoryLabel.trim();
    if (folderPattern !== undefined) rule.folderPattern = folderPattern.trim();
    if (defaultDepartment !== undefined) rule.defaultDepartment = defaultDepartment.trim();
    if (suggestedTags !== undefined) {
      rule.suggestedTags = Array.isArray(suggestedTags)
        ? suggestedTags
        : String(suggestedTags).split(',').map((s) => s.trim()).filter(Boolean);
    }
    if (isActive !== undefined) rule.isActive = Boolean(isActive);

    await rule.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'ClassificationRule',
      entityId: rule._id,
      details: `Updated classification rule "${rule.ruleName}". Reason: ${reason}`,
      previousValue: prev,
      newValue: {
        ruleName: rule.ruleName,
        prefix: rule.prefix,
        priority: rule.priority,
        folderPattern: rule.folderPattern,
        isActive: rule.isActive
      },
      reason: String(reason).trim(),
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Classification rule updated', rule);
  } catch (error) {
    next(error);
  }
};

export const deleteClassificationRule = async (req, res, next) => {
  try {
    const { id } = req.params;
    const reason = req.body?.reason || req.query?.reason || 'Removed unused classification rule';
    const rule = await ClassificationRule.findByIdAndDelete(id);
    if (!rule) return sendError(res, 'Classification rule not found', 404);

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'ClassificationRule',
      entityId: id,
      details: `Deleted classification rule "${rule.ruleName}"`,
      previousValue: { ruleName: rule.ruleName, prefix: rule.prefix, folderPattern: rule.folderPattern },
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Classification rule deleted', { id });
  } catch (error) {
    next(error);
  }
};

export const testClassificationRuleHandler = async (req, res, next) => {
  try {
    const { rule, sampleText } = req.body;
    const result = testClassificationSample(rule || {}, sampleText || '');
    return sendSuccess(res, 'Classification rule test completed', result);
  } catch (error) {
    next(error);
  }
};

// ========================================================
// BATCH CATEGORIES CRUD (PDF Slide 41 & 46)
// ========================================================
export const createBatchCategory = async (req, res, next) => {
  try {
    const { name, code, detectionKeywords = [], isPermanentDefault = false, description = '', reason = 'Added batch category' } = req.body;
    if (!name || !code) return sendError(res, 'Name and code are required', 400);

    const kwArr = Array.isArray(detectionKeywords)
      ? detectionKeywords
      : String(detectionKeywords).split(',').map((s) => s.trim()).filter(Boolean);

    const cat = await BatchCategory.create({
      name: name.trim(),
      code: code.trim().toUpperCase(),
      detectionKeywords: kwArr,
      isPermanentDefault: Boolean(isPermanentDefault),
      description: description.trim()
    });

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'BatchCategory',
      entityId: cat._id,
      details: `Created Batch Category ${cat.name} (${cat.code})`,
      newValue: { name: cat.name, code: cat.code, isPermanentDefault: cat.isPermanentDefault },
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Batch category created', cat, 201);
  } catch (error) {
    next(error);
  }
};

export const updateBatchCategory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, code, detectionKeywords, isPermanentDefault, description, isActive, reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return sendError(res, 'Reason for change is mandatory', 400);
    }

    const cat = await BatchCategory.findById(id);
    if (!cat) return sendError(res, 'Batch category not found', 404);

    const prev = { name: cat.name, isPermanentDefault: cat.isPermanentDefault, detectionKeywords: cat.detectionKeywords };

    if (name !== undefined) cat.name = name.trim();
    if (code !== undefined) cat.code = code.trim().toUpperCase();
    if (detectionKeywords !== undefined) {
      cat.detectionKeywords = Array.isArray(detectionKeywords)
        ? detectionKeywords
        : String(detectionKeywords).split(',').map((s) => s.trim()).filter(Boolean);
    }
    if (isPermanentDefault !== undefined) cat.isPermanentDefault = Boolean(isPermanentDefault);
    if (description !== undefined) cat.description = description.trim();
    if (isActive !== undefined) cat.isActive = Boolean(isActive);

    await cat.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'BatchCategory',
      entityId: cat._id,
      details: `Updated Batch Category ${cat.name}. Reason: ${reason}`,
      previousValue: prev,
      newValue: { name: cat.name, isPermanentDefault: cat.isPermanentDefault, detectionKeywords: cat.detectionKeywords },
      reason: String(reason).trim(),
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Batch category updated', cat);
  } catch (error) {
    next(error);
  }
};

// ========================================================
// PRODUCTS CRUD (PDF Slide 46)
// ========================================================
export const createProduct = async (req, res, next) => {
  try {
    const { name, code, dosageForm = 'Tablets', department = 'Production', description = '', reason = 'Added product master' } = req.body;
    if (!name || !code) return sendError(res, 'Product name and code are required', 400);

    const product = await Product.create({
      name: name.trim(),
      code: code.trim().toUpperCase(),
      dosageForm: dosageForm.trim(),
      department: department.trim(),
      description: description.trim()
    });

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'Product',
      entityId: product._id,
      details: `Added Product ${product.name} (${product.code})`,
      newValue: { name: product.name, code: product.code, dosageForm: product.dosageForm },
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Product created', product, 201);
  } catch (error) {
    next(error);
  }
};

export const updateProduct = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, code, dosageForm, department, description, isActive, reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return sendError(res, 'Reason for change is mandatory', 400);
    }

    const product = await Product.findById(id);
    if (!product) return sendError(res, 'Product not found', 404);

    const prev = { name: product.name, code: product.code, dosageForm: product.dosageForm, isActive: product.isActive };

    if (name !== undefined) product.name = name.trim();
    if (code !== undefined) product.code = code.trim().toUpperCase();
    if (dosageForm !== undefined) product.dosageForm = dosageForm.trim();
    if (department !== undefined) product.department = department.trim();
    if (description !== undefined) product.description = description.trim();
    if (isActive !== undefined) product.isActive = Boolean(isActive);

    await product.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'Product',
      entityId: product._id,
      details: `Updated Product ${product.name}. Reason: ${reason}`,
      previousValue: prev,
      newValue: { name: product.name, code: product.code, dosageForm: product.dosageForm, isActive: product.isActive },
      reason: String(reason).trim(),
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Product updated', product);
  } catch (error) {
    next(error);
  }
};

// ========================================================
// BUILDINGS & ROOMS CRUD WITH ACCESS RESTRICTION (Slide 46)
// ========================================================
export const createBuildingRoom = async (req, res, next) => {
  try {
    const {
      building,
      room,
      roomCode,
      areaType = 'Archive Room',
      isRestricted = false,
      restrictedRoles = [],
      allowedDepartments = [],
      description = '',
      reason = 'Registered vault building & room'
    } = req.body;

    if (!building || !room || !roomCode) {
      return sendError(res, 'Building, room, and room code are required', 400);
    }

    const br = await BuildingRoom.create({
      building: building.trim(),
      room: room.trim(),
      roomCode: roomCode.trim().toUpperCase(),
      areaType: areaType.trim(),
      isRestricted: Boolean(isRestricted),
      restrictedRoles: Array.isArray(restrictedRoles) ? restrictedRoles : [],
      allowedDepartments: Array.isArray(allowedDepartments) ? allowedDepartments : [],
      description: description.trim()
    });

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'BuildingRoom',
      entityId: br._id,
      details: `Created Building/Room ${br.building} › ${br.room} (${br.roomCode})`,
      newValue: { building: br.building, room: br.room, isRestricted: br.isRestricted },
      reason,
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Building & Room created', br, 201);
  } catch (error) {
    next(error);
  }
};

export const updateBuildingRoom = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { building, room, roomCode, areaType, isRestricted, restrictedRoles, allowedDepartments, description, isActive, reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return sendError(res, 'Reason for change is mandatory', 400);
    }

    const br = await BuildingRoom.findById(id);
    if (!br) return sendError(res, 'Building/Room not found', 404);

    const prev = { building: br.building, room: br.room, isRestricted: br.isRestricted, restrictedRoles: br.restrictedRoles };

    if (building !== undefined) br.building = building.trim();
    if (room !== undefined) br.room = room.trim();
    if (roomCode !== undefined) br.roomCode = roomCode.trim().toUpperCase();
    if (areaType !== undefined) br.areaType = areaType.trim();
    if (isRestricted !== undefined) br.isRestricted = Boolean(isRestricted);
    if (restrictedRoles !== undefined) br.restrictedRoles = Array.isArray(restrictedRoles) ? restrictedRoles : [];
    if (allowedDepartments !== undefined) br.allowedDepartments = Array.isArray(allowedDepartments) ? allowedDepartments : [];
    if (description !== undefined) br.description = description.trim();
    if (isActive !== undefined) br.isActive = Boolean(isActive);

    await br.save();

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.MASTER_DATA_CHANGE,
      entity: 'BuildingRoom',
      entityId: br._id,
      details: `Updated Building/Room ${br.building} › ${br.room}. Reason: ${reason}`,
      previousValue: prev,
      newValue: { building: br.building, room: br.room, isRestricted: br.isRestricted, restrictedRoles: br.restrictedRoles },
      reason: String(reason).trim(),
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Building & Room updated', br);
  } catch (error) {
    next(error);
  }
};
