import mongoose from 'mongoose';

const controlledCopySchema = new mongoose.Schema(
  {
    copyNumber: { type: String, required: true, unique: true, trim: true },
    document: { type: mongoose.Schema.Types.ObjectId, ref: 'Document', required: true, index: true },
    request: { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentRequest', default: null },
    issuedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    copyIndex: { type: Number, required: true, default: 1 },
    totalAuthorizedCopies: { type: Number, required: true, default: 1 },
    copyType: { type: String, enum: ['Print', 'Download', 'Official Issuance'], default: 'Print' },
    documentVersion: { type: String, default: '1.0' },
    watermarkText: { type: String, required: true },
    status: {
      type: String,
      enum: ['Active', 'Returned', 'Recalled', 'Destroyed'],
      default: 'Active'
    },
    recalledAt: { type: Date, default: null },
    recallReason: { type: String, default: '' },
    issuedAt: { type: Date, default: Date.now }
  },
  { timestamps: true }
);

export default mongoose.model('ControlledCopy', controlledCopySchema);
