import mongoose from 'mongoose';

const systemSettingSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: 'global_compliance'
    },
    sessionTimeoutMin: {
      type: String,
      default: '30'
    },
    maxPasswordAgeDays: {
      type: String,
      default: '90'
    },
    electronicSignatureStatement: {
      type: String,
      default: 'I certify that this record has been reviewed and executed in compliance with 21 CFR Part 11 and current Good Manufacturing Practices (cGMP).'
    },
    autoArchiveExpiredYears: {
      type: String,
      default: '7'
    },
    requireDualSignOffForDestruction: {
      type: Boolean,
      default: true
    },
    enforceBarcodeScanOnReturn: {
      type: Boolean,
      default: true
    },
    locationSeparator: {
      type: String,
      default: '-'
    },
    locationLevelNames: {
      building: { type: String, default: 'Building' },
      room: { type: String, default: 'Room' },
      aisle: { type: String, default: 'Aisle' },
      rack: { type: String, default: 'Rack' },
      section: { type: String, default: 'Section' },
      set: { type: String, default: 'Set (Bin)' },
      position: { type: String, default: 'Position' }
    },
    autoRenumberOnPermanentRemoval: {
      type: Boolean,
      default: true
    },
    aiProvider: {
      type: String,
      enum: ['offline', 'gemini', 'openai', 'anthropic'],
      default: 'gemini'
    },
    aiModelName: {
      type: String,
      default: 'gemini-flash-latest'
    },
    aiSendPassagesOnly: {
      type: Boolean,
      default: true
    },
    defaultDestructionMethod: {
      type: String,
      default: 'Certified Cross-Cut Shredding'
    },
    labelTemplateHeader: {
      type: String,
      default: 'DocuShield · VidyaGxP Pharma Vault'
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    }
  },
  {
    timestamps: true
  }
);

export default mongoose.model('SystemSetting', systemSettingSchema);

