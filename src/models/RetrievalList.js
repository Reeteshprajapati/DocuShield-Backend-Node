import mongoose from 'mongoose';

const retrievalItemSchema = new mongoose.Schema({
  document: { type: mongoose.Schema.Types.ObjectId, ref: 'Document', default: null },
  requestedQuery: { type: String, required: true, trim: true },
  matchConfidence: {
    type: String,
    enum: ['Exact', 'Batch', 'Fuzzy', 'Unmatched'],
    default: 'Exact'
  },
  matchScore: { type: Number, default: 100 },
  positionCode: { type: String, default: '' },
  building: { type: String, default: '' },
  room: { type: String, default: '' },
  aisle: { type: String, default: '' },
  rack: { type: String, default: '' },
  section: { type: String, default: '' },
  setCode: { type: String, default: '' },
  slotPosition: { type: Number, default: 0 },
  pickStatus: {
    type: String,
    enum: ['Pending', 'Picked', 'With Auditor', 'Returned', 'Misplaced', 'Unavailable'],
    default: 'Pending'
  },
  pickedAt: { type: Date, default: null },
  returnedAt: { type: Date, default: null },
  returnLocationCode: { type: String, default: '' },
  wrongSetFlag: { type: Boolean, default: false },
  notes: { type: String, default: '' }
});

const retrievalListSchema = new mongoose.Schema(
  {
    listNumber: { type: String, required: true, unique: true, trim: true },
    title: { type: String, required: true, trim: true },
    auditorName: { type: String, required: true, trim: true },
    inspectionRef: { type: String, default: '', trim: true },
    rawInputText: { type: String, default: '' },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    assignedPicker: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    items: [retrievalItemSchema],
    status: {
      type: String,
      enum: ['Draft', 'Picking', 'With Auditor', 'Returning', 'Closed'],
      default: 'Draft'
    },
    handedToAuditorAt: { type: Date, default: null },
    auditorSignature: {
      signedBy: { type: String, default: '' },
      signedAt: { type: Date, default: null },
      remarks: { type: String, default: '' }
    },
    closedAt: { type: Date, default: null },
    notes: { type: String, default: '' }
  },
  { timestamps: true }
);

export default mongoose.model('RetrievalList', retrievalListSchema);
