import mongoose from 'mongoose';

const buildingRoomSchema = new mongoose.Schema({
  building: {
    type: String,
    required: true,
    trim: true
  },
  room: {
    type: String,
    required: true,
    trim: true
  },
  roomCode: {
    type: String,
    required: true,
    unique: true,
    uppercase: true,
    trim: true
  },
  areaType: {
    type: String,
    default: 'Archive Room',
    trim: true
  },
  restrictedRoles: [{
    type: String,
    trim: true
  }],
  allowedDepartments: [{
    type: String,
    trim: true
  }],
  isRestricted: {
    type: Boolean,
    default: false
  },
  description: {
    type: String,
    default: '',
    trim: true
  },
  isActive: {
    type: Boolean,
    default: true
  }
}, {
  timestamps: true
});

export default mongoose.model('BuildingRoom', buildingRoomSchema);
