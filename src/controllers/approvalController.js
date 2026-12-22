import Approval from '../models/Approval.js';
import DocumentRequest from '../models/DocumentRequest.js';
import Handover from '../models/Handover.js';
import Notification from '../models/Notification.js';
import CheckoutRecord from '../models/CheckoutRecord.js';
import Document from '../models/Document.js';
import User from '../models/User.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { logAuditEvent } from '../services/auditService.js';
import { AUDIT_ACTIONS, REQUEST_STATUSES, PHYSICAL_STATUSES } from '../constants/index.js';

export const getApprovals = async (req, res, next) => {
  try {
    const { status = 'Pending', type } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (type) filter.type = type;

    const approvals = await Approval.find(filter)
      .populate({
        path: 'request',
        populate: { path: 'requester', select: 'name email department employeeId' }
      })
      .populate({
        path: 'handover',
        populate: [
          { path: 'previousCustodian', select: 'name email department employeeId' },
          { path: 'newCustodian', select: 'name email department employeeId' },
          { path: 'documents', select: 'documentNumber title version department' }
        ]
      })
      .populate('document', 'documentNumber title version status physicalStatus department')
      .populate('approver', 'name email role')
      .sort({ createdAt: -1 });

    return sendSuccess(res, 'Approvals list retrieved', approvals);
  } catch (error) {
    next(error);
  }
};

export const approveRequest = async (req, res, next) => {
  try {
    const {
      comments = '',
      signatureMeaning = 'I approve this record in compliance with 21 CFR Part 11 requirements.',
      password,
      username,
      email
    } = req.body;

    const approval = await Approval.findById(req.params.id)
      .populate('request')
      .populate('document');

    if (!approval) {
      return sendError(res, 'Approval record not found', 404);
    }

    if (approval.status !== 'Pending') {
      return sendError(res, `Cannot approve: Item is already ${approval.status}`, 400);
    }

    // 21 CFR Part 11 Dual-Factor Re-Authentication Check
    const enteredEmail = (email || username || req.body.email || req.body.username || '').trim().toLowerCase();
    if (!enteredEmail) {
      return sendError(res, 'Authorized email is required for 21 CFR Part 11 electronic signature.', 400);
    }

    if (!password) {
      return sendError(res, 'Security password is required for 21 CFR Part 11 electronic signature authentication.', 400);
    }

    const signingUser = await User.findById(req.user._id).select('+password');
    if (!signingUser) {
      return sendError(res, 'Authorized signing user not found', 404);
    }

    // Strict Email verification: Must match logged-in user's registered email
    if (signingUser.email.toLowerCase() !== enteredEmail) {
      return sendError(res, `Invalid Email: Entered email does not match your authorized account (${signingUser.email}).`, 401);
    }

    // Strict Password verification: Must match account password
    const isMatch = await signingUser.comparePassword(password);
    if (!isMatch) {
      return sendError(res, 'Invalid Password: Authentication failed. Please enter your correct password.', 401);
    }

    approval.status = 'Approved';
    approval.approver = req.user._id;
    approval.comments = comments;
    approval.actionDate = new Date();
    approval.electronicSignature = {
      signedBy: `${signingUser.name} (${signingUser.employeeId || signingUser.email})`,
      signedAt: new Date(),
      meaning: signatureMeaning
    };
    await approval.save();

    // If attached to a DocumentRequest, update the request status
    if (approval.request) {
      const request = await DocumentRequest.findById(approval.request._id);
      if (request) {
        request.status = REQUEST_STATUSES.APPROVED;
        request.approvedBy = req.user._id;
        request.approvalDate = new Date();
        request.remarks = comments;
        await request.save();

        // If it was a Checkout request, create an active checkout record automatically
        if (request.requestType === 'Checkout') {
          const count = await CheckoutRecord.countDocuments();
          const checkoutNumber = `CHK-2026-${String(count + 1).padStart(4, '0')}`;
          const checkout = new CheckoutRecord({
            checkoutNumber,
            document: request.document,
            user: request.requester,
            department: request.department,
            purpose: request.purpose || request.reason,
            checkoutDate: new Date(),
            expectedReturnDate: request.expectedReturnDate || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            status: 'Active',
            approvedBy: req.user._id,
            conditionOnCheckout: 'Good'
          });
          await checkout.save();

          // Update Document physical status
          await Document.findByIdAndUpdate(request.document, {
            physicalStatus: PHYSICAL_STATUSES.CHECKED_OUT
          });
        }

        // Notify requester
        await Notification.create({
          recipient: request.requester,
          title: `Request ${request.requestNumber} Approved`,
          message: `Your ${request.requestType} request for ${approval.document?.documentNumber || 'document'} was approved by ${req.user.name}.`,
          type: 'success',
          link: '/workflow/requests'
        });
      }
    }

    // If attached to a Custody Handover, synchronize handover & document custody
    if (approval.handover) {
      const handover = await Handover.findById(approval.handover);
      if (handover && handover.status === 'Pending Acceptance') {
        handover.status = 'Accepted';
        handover.acceptedDate = new Date();
        await handover.save();

        await Document.updateMany(
          { _id: { $in: handover.documents } },
          { currentCustodian: handover.newCustodian }
        );

        await Notification.create({
          recipient: handover.previousCustodian,
          title: `Custody Transfer Accepted: ${handover.handoverNumber}`,
          message: `${req.user.name} accepted custody of ${handover.documents.length} document(s).`,
          type: 'success',
          link: '/physical/custody'
        });
      }
    }

    // Log GxP Audit event
    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.APPROVE,
      entity: 'Approval',
      entityId: approval._id,
      details: `Approved ${approval.type} for document ${approval.document?.documentNumber}. Comments: ${comments}`,
      reason: comments,
      signature: {
        signerName: `${signingUser.name} (${signingUser.employeeId || signingUser.email})`,
        signerRole: signingUser.role,
        meaning: signatureMeaning,
        signedAt: approval.actionDate
      },
      metadata: {
        approvalId: approval._id,
        documentId: String(approval.document?._id || ''),
        documentNumber: approval.document?.documentNumber || '',
        requestId: approval.request?._id ? String(approval.request._id) : '',
        signatureMeaning
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Request approved successfully', approval);
  } catch (error) {
    next(error);
  }
};

export const rejectRequest = async (req, res, next) => {
  try {
    const { comments = 'Rejected by QA review' } = req.body;
    const approval = await Approval.findById(req.params.id)
      .populate('request')
      .populate('document');

    if (!approval) {
      return sendError(res, 'Approval record not found', 404);
    }

    if (approval.status !== 'Pending') {
      return sendError(res, `Cannot reject: Item is already ${approval.status}`, 400);
    }

    approval.status = 'Rejected';
    approval.approver = req.user._id;
    approval.comments = comments;
    approval.actionDate = new Date();
    await approval.save();

    if (approval.request) {
      const request = await DocumentRequest.findById(approval.request._id);
      if (request) {
        request.status = REQUEST_STATUSES.REJECTED;
        request.rejectionReason = comments;
        await request.save();

        await Notification.create({
          recipient: request.requester,
          title: `Request ${request.requestNumber} Rejected`,
          message: `Your ${request.requestType} request for ${approval.document?.documentNumber || 'document'} was rejected: ${comments}`,
          type: 'alert',
          link: '/workflow/requests'
        });
      }
    }

    // If attached to a Custody Handover, synchronize handover rejection
    if (approval.handover) {
      const handover = await Handover.findById(approval.handover);
      if (handover && handover.status === 'Pending Acceptance') {
        handover.status = 'Rejected';
        handover.rejectedDate = new Date();
        handover.rejectionReason = comments;
        await handover.save();

        await Notification.create({
          recipient: handover.previousCustodian,
          title: `Custody Transfer Rejected: ${handover.handoverNumber}`,
          message: `Custody transfer for ${handover.handoverNumber} was rejected by ${req.user.name}. Reason: ${comments}`,
          type: 'alert',
          link: '/physical/custody'
        });
      }
    }

    await logAuditEvent({
      user: req.user,
      action: AUDIT_ACTIONS.REJECT,
      entity: 'Approval',
      entityId: approval._id,
      details: `Rejected ${approval.type} for document ${approval.document?.documentNumber}. Reason: ${comments}`,
      reason: comments,
      metadata: {
        approvalId: approval._id,
        documentId: String(approval.document?._id || ''),
        documentNumber: approval.document?.documentNumber || '',
        requestId: approval.request?._id ? String(approval.request._id) : ''
      },
      ipAddress: req.ip || '127.0.0.1'
    });

    return sendSuccess(res, 'Request rejected', approval);
  } catch (error) {
    next(error);
  }
};

