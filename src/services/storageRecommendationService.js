import StorageLocation from '../models/StorageLocation.js';
import Document from '../models/Document.js';
import { buildPositionCode, buildSetCode } from './positionService.js';

/**
 * 5-Factor Smart Storage Assistant (PDF Slide 29):
 * 1. Series grouping (same product/type/year already in set)
 * 2. Department & restricted rooms
 * 3. Set capacity (avoids full & >90% sets)
 * 4. Retention: archive vs active
 * 5. Retrieval frequency (SOPs prioritized for lower-cost operational aisles)
 */
export const recommendStorageLocationsTop3 = async ({
  department = '',
  documentType = '',
  product = '',
  batchCategory = '',
  year = ''
}) => {
  try {
    const [locations, docs] = await Promise.all([
      StorageLocation.find({ status: { $ne: 'Maintenance' } }).lean(),
      Document.find({ destructionStatus: { $ne: 'Destroyed' } })
        .select('storageLocation documentType product department slotPosition effectiveDate createdAt')
        .lean()
    ]);

    const docsByLoc = {};
    for (const d of docs) {
      const k = String(d.storageLocation || '');
      if (!docsByLoc[k]) docsByLoc[k] = [];
      docsByLoc[k].push(d);
    }

    const isArchiveType = /BMR|BPR|BCR|Validation/i.test(documentType) || /Archive/i.test(batchCategory);
    const targetYear = String(year || new Date().getFullYear());
    const scored = [];
    const rebalanceHints = [];

    for (const loc of locations) {
      const setDocs = docsByLoc[String(loc._id)] || [];
      const occupancy = setDocs.length;
      const capacity = Math.max(1, loc.capacity || 25);
      const fillRatio = occupancy / capacity;

      // Rebalance alert check for sets over 90%
      if (fillRatio >= 0.9) {
        rebalanceHints.push({
          locationId: loc._id,
          setCode: buildSetCode(loc),
          occupancy,
          capacity,
          fillPercent: Math.round(fillRatio * 100),
          message: `Set ${buildSetCode(loc)} is ${Math.round(fillRatio * 100)}% full (${occupancy}/${capacity}): move superseded or historical records to free space.`
        });
      }

      // Full sets can never be chosen (PDF Slide 27 & 29)
      if (occupancy >= capacity) continue;

      let score = 50;
      const reasons = [];

      // Factor 1: Series grouping (same product or doc type already inside set)
      const sameProductCount = product
        ? setDocs.filter((d) => (d.product || '').toLowerCase().includes(product.toLowerCase())).length
        : 0;
      const sameTypeCount = documentType
        ? setDocs.filter((d) => (d.documentType || '').toLowerCase() === documentType.toLowerCase()).length
        : 0;

      if (sameProductCount > 0) {
        score += 28;
        reasons.push(`holds ${sameProductCount} other ${product} ${targetYear} record(s)`);
      } else if (sameTypeCount > 0) {
        score += 18;
        reasons.push(`same document series (${sameTypeCount} matching record(s))`);
      }

      // Factor 2: Department & restricted room alignment
      if (department && (loc.department || '').toLowerCase().includes(department.toLowerCase())) {
        score += 20;
        reasons.push(`${loc.department} aisle alignment`);
      }

      // Factor 3: Set capacity (avoid >90%)
      if (fillRatio < 0.7) {
        score += 15;
      } else if (fillRatio < 0.9) {
        score += 6;
      } else {
        score -= 20;
      }

      // Factor 4: Retention: archive vs active
      const isArchiveLoc = /Archive/i.test(loc.area || '') || loc.storageClass === 'Archive';
      if (isArchiveType && isArchiveLoc) {
        score += 12;
        reasons.push('archive-grade retention vault');
      } else if (!isArchiveType && !isArchiveLoc) {
        score += 10;
        reasons.push('active operational floor retrieval');
      }

      // Factor 5: Retrieval frequency (lower aisle/rack index = faster access for SOPs)
      if (!isArchiveType && ['A', 'B'].includes((loc.aisle || 'A').toUpperCase())) {
        score += 8;
        reasons.push('lower retrieval cost');
      }

      const nextSlot = occupancy + 1;
      const nextPositionCode = buildPositionCode(loc, nextSlot);

      scored.push({
        locationId: loc._id,
        building: loc.building,
        area: loc.area,
        room: loc.room,
        aisle: loc.aisle || 'A',
        rack: loc.rack,
        section: loc.section || 'S1',
        bin: loc.bin,
        setCode: buildSetCode(loc),
        nextSlot,
        nextPositionCode,
        code: loc.code,
        capacity,
        currentOccupancy: occupancy,
        occupancyPercentage: Math.round(fillRatio * 100),
        department: loc.department,
        score,
        reason: reasons.length > 0
          ? `Suggested ${nextPositionCode}: ${reasons.join(' · ')}`
          : `Available space in ${loc.building} (${occupancy}/${capacity})`
      });
    }

    scored.sort((a, b) => b.score - a.score);

    return {
      topSuggestions: scored.slice(0, 3),
      rebalanceHints
    };
  } catch (error) {
    console.error('[Smart Storage Error]', error.message);
    return { topSuggestions: [], rebalanceHints: [] };
  }
};

export const recommendStorageLocation = async (params = {}) => {
  const { topSuggestions } = await recommendStorageLocationsTop3(params);
  return topSuggestions[0] || null;
};
