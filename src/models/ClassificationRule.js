import mongoose from 'mongoose';

const classificationRuleSchema = new mongoose.Schema({
  ruleName: {
    type: String,
    required: true,
    trim: true
  },
  prefix: {
    type: String,
    default: '',
    uppercase: true,
    trim: true
  },
  priority: {
    type: Number,
    default: 10,
    index: true
  },
  keywords: [{
    type: String,
    trim: true
  }],
  documentType: {
    type: String,
    required: true,
    trim: true
  },
  categoryLabel: {
    type: String,
    default: '',
    trim: true
  },
  folderPattern: {
    type: String,
    required: true,
    default: '{type} / {dept}',
    trim: true
  },
  defaultDepartment: {
    type: String,
    default: 'Quality Assurance',
    trim: true
  },
  suggestedTags: [{
    type: String,
    trim: true
  }],
  isActive: {
    type: Boolean,
    default: true
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  }
}, {
  timestamps: true
});

export default mongoose.model('ClassificationRule', classificationRuleSchema);
