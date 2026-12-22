import DocumentRequest from '../models/DocumentRequest.js';
import Approval from '../models/Approval.js';
import Document from '../models/Document.js';
import Notification from '../models/Notification.js';
import User from '../models/User.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { logAuditEvent } from '../services/auditService.js';
import { AUDIT_ACTIONS, REQUEST_STATUSES, REQUEST_TYPES, ROLES } from '../constants/index.js';

const APPROVAL_TYPE_MAP = {
  [REQUEST_TYPES.PRINT]: 'Print Request',
  [REQUEST_TYPES.DOWNLOAD]: 'Download Request',
  [REQUEST_TYPES.CONTROLLED_COPY]: 'Controlled-Copy',
  [REQUEST_TYPES.CHECKOUT]: 'Checkout Request',
  [REQUEST_TYPES.RETURN]: 'Return Verification',
  [REQUEST_TYPES.CUSTODY_CHANGE]: 'Custody Transfer',
  [REQUEST_TYPES.DOCUMENT_CHANGE]: 'Document Change Request'
};

export const createRequest = async (req, res, next) => {
  try {
    const {
      documentId,
      requestType,
      reason,
      purpose = 'Operational Reference',
      urgency = 'Normal',
      copiesRequested = 1,
      expectedReturnDate = null,
      remarks = ''
    } = req.body;

    if (!documentId || !requestType || !reason) {
      return sendError(res, 'Document ID, request type, and justification reason are mandatory', 400);
    }

    if (!Object.values(REQUEST_TYPES).includes(requestType)) {
      return sendError(res, `Invalid request type: ${requestType}`, 400);
    }

    const doc = await Document.findById(documentId);
    if (!doc) {
      return sendError(res, 'Document not found', 404);
    }

    // GxP Role-based permission verification for specific request types
    const userRole = req.user.role || ROLES.USER;
    const isQAorAdmin = [ROLES.ADMIN, ROLES.QA, ROLES.QA_MANAGER, ROLES.DOCUMENT_CONTROLLER].includes(userRole);
    const isDeptHead = userRole === ROLES.DEPARTMENT_HEAD;
    const isCustodian = userRole === ROLES.CUSTODIAN;

    // Normalize any label aliases to standard GxP keys
    let normalizedType = requestType;
    if (requestType === 'Controlled Official Issuance') normalizedType = 'Controlled-Copy';
    if (requestType === 'Custody Transfer') normalizedType = 'Custody Change';
    if (requestType === 'Revision Request') normalizedType = 'Document Change';

    if (normalizedType === 'Controlled-Copy' && !isQAorAdmin && !isDeptHead) {
      return sendError(res, 'Only Department Head, QA, or Document Controllers can request Controlled Official Issuance', 403);
    }
    if (normalizedType === 'Download' && !isQAorAdmin && !isDeptHead) {
      return sendError(res, 'Electronic controlled PDF downloads require Department Head or QA authorization', 403);
    }
    if (normalizedType === 'Document Change' && !isQAorAdmin && !isDeptHead) {
      return sendError(res, 'Document Revision Requests require Department Head or QA authorization', 403);
    }
    if (normalizedType === 'Custody Change' && !isQAorAdmin && !isCustodian) {
      return sendError(res, 'Custody Transfer requests require Custodian or QA authorization', 403);
    }

    // Auto-generate Request Number
    const count = await DocumentRequest.countDocuments();
    const requestNumber = `REQ-2026-${String(count + 1).padStart(4, '0')}`;

    const newRequest = new DocumentRequest({
      requestNumber,
      requestType: normalizedType,
      document: doc._id,
      requester: req.user._id,
      department: req.user.department || doc.department,
      reason,
      purpose,
      urgency,
      copiesRequested: Number(copiesRequested) || 1,
      expectedReturnDate: expectedReturnDate ? new Date(expectedReturnDate) : null,
      remarks,
      status: REQUEST_STATUSES.PENDING
    });

    await newRequest.save();

    // Map requestType to friendly Approval type enum
    let approvalType = `${normalizedType} Request`;
    if (normalizedType === 'Controlled-Copy') approvalType = 'Controlled-Copy Request';
    else if (normalizedType === 'Custody Change') approvalType = 'Custody Transfer';
    else if (normalizedType === 'Document Change') approvalType = 'Document Revision Request';
    else if (normalizedType === 'Print') approvalType = 'Print Request';
    else if (normalizedType === 'Download') approvalType = 'Download Request';
    else if (normalizedType === 'Checkout') approvalType = 'Checkout Request';

    // Create an associated Approval task for QA / Doc Controller
    const approval = new Approval({
      request: newRequest._id,
      document: doc._id,
      type: approvalType,
      approver: req.user._id, // Will be acted on by authorized QA
      status: 'Pending',
      comments: `Request ${requestNumber} submitted by ${req.user.name}`
    });

    await newRequest.validate();
    await approval.validate();

    await newRequest.save();
    try {
      await approval.save();
    } catch (approvalErr) {
      await DocumentRequest.deleteOne({ _id: newRequest._id });
      throw approvalErr;
    }

    // Notify QA Users
    const qaUsers = await User.find({ role: { $in: [ROLES.QA, ROLES.QA_MANAGER, ROLES.DOCUMENT_CONTROLLER, ROLES.ADMIN] } }).limit(5);
    for (const qa of qaUsers) {
      await Notification.create({
        recipient: qa._id,
        title: `New ${requestType} Request: ${requestNumber}`,
        message: `${req.user.name} requested ${requestType} for ${doc.documentNumber} (${doc.title}).`,
        type: urgency === 'Urgent' ? 'warning' : 'info',
        link: `/workflow/approvals`
      });
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.REQUEST_CREATE,
      entity: 'DocumentRequest',
      entityId: newRequest._id,
      details: `Submitted ${requestType} request [${requestNumber}] for document ${doc.documentNumber}.`,
      reason,
      metadata: {
        documentId: String(doc._id),
        documentNumber: doc.documentNumber,
        requestNumber,
        requestType: normalizedType
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    const populated = await DocumentRequest.findById(newRequest._id)
      .populate('document', 'documentNumber title version status')
      .populate('requester', 'name email department');

    return sendSuccess(res, 'Request created and submitted for QA approval', populated, 201);
  } catch (error) {
    next(error);
  }
};

export const getRequests = async (req, res, next) => {
  try {
    const { status, type, documentId, myOnly } = req.query;
    const filter = {};

    if (status) filter.status = status;
    if (type) filter.requestType = type;
    if (documentId) filter.document = documentId;
    if (myOnly === 'true') filter.requester = req.user._id;

    const requests = await DocumentRequest.find(filter)
      .populate('document', 'documentNumber title version status physicalStatus')
      .populate('requester', 'name email department employeeId')
      .populate('approvedBy', 'name email role')
      .sort({ createdAt: -1 });

    return sendSuccess(res, 'Requests retrieved', requests);
  } catch (error) {
    next(error);
  }
};

export const getRequestById = async (req, res, next) => {
  try {
    const request = await DocumentRequest.findById(req.params.id)
      .populate('document')
      .populate('requester', 'name email department employeeId')
      .populate('approvedBy', 'name email role');

    if (!request) {
      return sendError(res, 'Request not found', 404);
    }

    return sendSuccess(res, 'Request details retrieved', request);
  } catch (error) {
    next(error);
  }
};

export const cancelRequest = async (req, res, next) => {
  try {
    const request = await DocumentRequest.findById(req.params.id);
    if (!request) return sendError(res, 'Request not found', 404);

    if (String(request.requester) !== String(req.user._id) && req.user.role !== ROLES.ADMIN) {
      return sendError(res, 'Only the original requester or Administrator can cancel this request', 403);
    }

    if (request.status !== REQUEST_STATUSES.PENDING) {
      return sendError(res, `Cannot cancel request in '${request.status}' state`, 400);
    }

    request.status = REQUEST_STATUSES.CANCELLED;
    await request.save();

    await Approval.updateMany({ request: request._id }, { status: 'Rejected', comments: 'Cancelled by requester' });

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.REQUEST_CANCEL,
      entity: 'DocumentRequest',
      entityId: request._id,
      details: `Cancelled ${request.requestType} request [${request.requestNumber}].`,
      reason: 'Cancelled by requester',
      metadata: {
        documentId: String(request.document),
        requestNumber: request.requestNumber
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Request cancelled successfully', request);
  } catch (error) {
    next(error);
  }
};

