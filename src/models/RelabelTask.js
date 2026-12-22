import mongoose from 'mongoose';

const relabelItemSchema = new mongoose.Schema({
  document: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Document',
    required: true
  },
  documentNumber: {
    type: String,
    required: true
  },
  title: {
    type: String,
    default: ''
  },
  oldCode: {
    type: String,
    required: true
  },
  newCode: {
    type: String,
    required: true
  },
  scannedVerified: {
    type: Boolean,
    default: false
  },
  scannedAt: {
    type: Date,
    default: null
  },
  scannedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  }
});

const relabelTaskSchema = new mongoose.Schema({
  taskNumber: {
    type: String,
    required: true,
    unique: true,
    trim: true
  },
  storageLocation: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'StorageLocation',
    required: true
  },
  setCode: {
    type: String,
    required: true
  },
  triggerReason: {
    type: String,
    enum: ['Permanent Removal', 'Insert at Position', 'Rebalance', 'Migration'],
    default: 'Permanent Removal'
  },
  reasonDetails: {
    type: String,
    default: ''
  },
  triggeredBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  status: {
    type: String,
    enum: ['Pending', 'In Progress', 'Completed'],
    default: 'Pending',
    index: true
  },
  items: [relabelItemSchema],
  completedAt: {
    type: Date,
    default: null
  }
}, {
  timestamps: true
});

export default mongoose.model('RelabelTask', relabelTaskSchema);
