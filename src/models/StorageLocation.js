import mongoose from 'mongoose';

const storageLocationSchema = new mongoose.Schema({
  building: {
    type: String,
    required: true,
    trim: true
  },
  area: {
    type: String,
    required: true,
    trim: true
  },
  room: {
    type: String,
    required: true,
    trim: true
  },
  aisle: {
    type: String,
    trim: true,
    default: 'A'
  },
  rack: {
    type: String,
    required: true,
    trim: true
  },
  section: {
    type: String,
    trim: true,
    default: 'S1'
  },
  shelf: {
    type: String,
    required: true,
    trim: true
  },
  bin: {
    type: String,
    required: true,
    trim: true
  },
  setCode: {
    type: String,
    trim: true,
    default: ''
  },
  box: {
    type: String,
    trim: true,
    default: 'BX-01'
  },
  code: {
    type: String,
    unique: true,
    required: true,
    trim: true
  },
  capacity: {
    type: Number,
    required: true,
    default: 25
  },
  currentOccupancy: {
    type: Number,
    default: 0
  },
  department: {
    type: String,
    default: 'General'
  },
  storageClass: {
    type: String,
    enum: ['Active', 'Archive'],
    default: 'Active'
  },
  isRestricted: {
    type: Boolean,
    default: false
  },
  status: {
    type: String,
    enum: ['Available', 'Near Full', 'Full', 'Maintenance'],
    default: 'Available'
  },
  remarks: {
    type: String,
    default: ''
  }
}, {
  timestamps: true
});

storageLocationSchema.pre('save', function (next) {
  if (!this.setCode) {
    const a = this.aisle || 'A';
    const rk = (this.rack || 'A1').replace(/^RK-?/i, '');
    const sec = this.section || `S${(this.shelf || '1').replace(/\D/g, '') || '1'}`;
    const bn = (this.bin || 'B').replace(/^BIN-?/i, '');
    this.setCode = `${a}-${rk}-${sec}-${bn}`;
  }
  if (this.currentOccupancy >= this.capacity) {
    this.status = 'Full';
  } else if (this.currentOccupancy >= this.capacity * 0.9) {
    this.status = 'Near Full';
  } else if (this.status !== 'Maintenance') {
    this.status = 'Available';
  }
  next();
});

export default mongoose.model('StorageLocation', storageLocationSchema);
