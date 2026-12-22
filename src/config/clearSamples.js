import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';

import Document from '../models/Document.js';
import DocumentVersion from '../models/DocumentVersion.js';
import DocumentRequest from '../models/DocumentRequest.js';
import Approval from '../models/Approval.js';
import Handover from '../models/Handover.js';
import CheckoutRecord from '../models/CheckoutRecord.js';
import RelabelTask from '../models/RelabelTask.js';
import RetrievalList from '../models/RetrievalList.js';
import DestructionRequest from '../models/DestructionRequest.js';
import ControlledCopy from '../models/ControlledCopy.js';
import PhysicalAudit from '../models/PhysicalAudit.js';
import Product from '../models/Product.js';
import BuildingRoom from '../models/BuildingRoom.js';
import SavedSearch from '../models/SavedSearch.js';
import Notification from '../models/Notification.js';
import StorageLocation from '../models/StorageLocation.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadsDir = path.resolve(__dirname, '../uploads');

const clearSamples = async () => {
  try {
    const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/docushield';
    await mongoose.connect(mongoUri);

    const [docRes] = await Promise.all([
      Document.deleteMany({}),
      DocumentVersion.deleteMany({}),
      DocumentRequest.deleteMany({}),
      Approval.deleteMany({}),
      Handover.deleteMany({}),
      CheckoutRecord.deleteMany({}),
      RelabelTask.deleteMany({}),
      RetrievalList.deleteMany({}),
      DestructionRequest.deleteMany({}),
      ControlledCopy.deleteMany({}),
      PhysicalAudit.deleteMany({}),
      Product.deleteMany({}),
      BuildingRoom.deleteMany({}),
      SavedSearch.deleteMany({}),
      Notification.deleteMany({})
    ]);

    await StorageLocation.updateMany({}, { $set: { currentOccupancy: 0, status: 'Available' } });

    let filesRemoved = 0;
    if (fs.existsSync(uploadsDir)) {
      for (const fname of fs.readdirSync(uploadsDir)) {
        if (fname === '.gitkeep') continue;
        try {
          fs.unlinkSync(path.join(uploadsDir, fname));
          filesRemoved++;
        } catch {
          // ignore
        }
      }
    }

    console.log(`[CleanSamples] Removed ${docRes.deletedCount || 0} DB documents, workflow records, sample products/rooms, and ${filesRemoved} file(s) from Backend/src/uploads.`);
    process.exit(0);
  } catch (err) {
    console.error('[CleanSamples Error]', err);
    process.exit(1);
  }
};

clearSamples();
