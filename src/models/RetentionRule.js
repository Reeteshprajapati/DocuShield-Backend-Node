import mongoose from 'mongoose';

const retentionRuleSchema = new mongoose.Schema(
  {
    documentType: { type: String, required: true, trim: true },
    batchCategory: { type: String, default: 'All', trim: true },
    retentionYears: { type: Number, default: 5, min: 1, max: 100 },
    startBasis: {
      type: String,
      enum: ['manufacturing', 'expiry', 'effective', 'upload', 'superseded'],
      default: 'effective'
    },
    alertWindowDays: { type: Number, default: 60, min: 1 },
    isPermanent: { type: Boolean, default: false },
    legalBasis: { type: String, default: '21 CFR Part 211 / EU GMP Annex 11' },
    isActive: { type: Boolean, default: true }
  },
  { timestamps: true }
);

retentionRuleSchema.index({ documentType: 1, batchCategory: 1 }, { unique: true });

export default mongoose.model('RetentionRule', retentionRuleSchema);
