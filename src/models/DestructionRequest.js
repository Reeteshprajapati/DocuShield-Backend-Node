import mongoose from 'mongoose';

const destructionRequestSchema = new mongoose.Schema(
  {
    destructionNumber: { type: String, required: true, unique: true, trim: true },
    document: { type: mongoose.Schema.Types.ObjectId, ref: 'Document', required: true, index: true },
    requestType: {
      type: String,
      enum: ['Destruction', 'Extend Retention'],
      default: 'Destruction'
    },
    status: {
      type: String,
      enum: ['Requested', 'Approved / Queued', 'Awaiting Verification', 'Completed', 'Rejected', 'Extended'],
      default: 'Requested'
    },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    requestedAt: { type: Date, default: Date.now },
    justification: { type: String, required: true },
    extensionMonths: { type: Number, default: 12 },

    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    approvedAt: { type: Date, default: null },
    qaComments: { type: String, default: '' },

    doer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    doerExecutedAt: { type: Date, default: null },
    scannedQrVerified: { type: Boolean, default: false },
    destructionMethod: { type: String, default: '' },
    evidencePhotoDataUrl: { type: String, default: '' },
    doerSignature: {
      signedBy: { type: String, default: '' },
      signedAt: { type: Date, default: null }
    },

    verifier: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    verifiedAt: { type: Date, default: null },
    verifierDecision: { type: String, enum: ['', 'Approved', 'Rejected'], default: '' },
    verifierRemarks: { type: String, default: '' },
    verifierSignature: {
      signedBy: { type: String, default: '' },
      signedAt: { type: Date, default: null }
    },

    certificateNumber: { type: String, default: '' }
  },
  { timestamps: true }
);

export default mongoose.model('DestructionRequest', destructionRequestSchema);
