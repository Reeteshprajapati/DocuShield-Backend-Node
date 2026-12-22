import ClassificationRule from '../models/ClassificationRule.js';
import BatchCategory from '../models/BatchCategory.js';
import Product from '../models/Product.js';
import BuildingRoom from '../models/BuildingRoom.js';

export const ensureMasterDefaults = async () => {
  try {
    const [ruleCount, catCount, prodCount, roomCount] = await Promise.all([
      ClassificationRule.countDocuments(),
      BatchCategory.countDocuments(),
      Product.countDocuments(),
      BuildingRoom.countDocuments()
    ]);

    const tasks = [];

    if (ruleCount === 0) {
      tasks.push(
        ClassificationRule.insertMany([
          {
            ruleName: 'QA SOP',
            prefix: 'SOP/QA/',
            priority: 10,
            keywords: ['quality assurance sop', 'qa sop', 'sop-qa', 'sop/qa'],
            documentType: 'Standard Operating Procedure (SOP)',
            categoryLabel: 'QA SOP',
            folderPattern: 'SOPs / QA SOP',
            defaultDepartment: 'Quality Assurance',
            suggestedTags: ['SOP', 'QA', 'QualityProcedure']
          },
          {
            ruleName: 'IT SOP',
            prefix: 'SOP/IT/',
            priority: 10,
            keywords: ['information technology sop', 'it sop', 'sop-it', 'sop/it', 'computer system'],
            documentType: 'Standard Operating Procedure (SOP)',
            categoryLabel: 'IT SOP',
            folderPattern: 'SOPs / IT SOP',
            defaultDepartment: 'Information Technology',
            suggestedTags: ['SOP', 'IT', 'CSV', 'Annex11']
          },
          {
            ruleName: 'Production SOP',
            prefix: 'SOP/PRD/',
            priority: 10,
            keywords: ['production sop', 'sop-prd', 'sop/prd', 'granulation', 'compression', 'line clearance'],
            documentType: 'Standard Operating Procedure (SOP)',
            categoryLabel: 'Production SOP',
            folderPattern: 'SOPs / Production SOP',
            defaultDepartment: 'Production',
            suggestedTags: ['SOP', 'Production', 'Manufacturing']
          },
          {
            ruleName: 'QC SOP',
            prefix: 'SOP/QC/',
            priority: 10,
            keywords: ['quality control sop', 'qc sop', 'sop-qc', 'sop/qc', 'hplc', 'stability sample'],
            documentType: 'Standard Operating Procedure (SOP)',
            categoryLabel: 'QC SOP',
            folderPattern: 'SOPs / QC SOP',
            defaultDepartment: 'Quality Control',
            suggestedTags: ['SOP', 'QC', 'HPLC', 'Laboratory']
          },
          {
            ruleName: 'Product Quality Review (PQR)',
            prefix: 'PQR',
            priority: 12,
            keywords: ['annual product quality review', 'product quality review', 'apqr', 'pqr no', 'pqr report'],
            documentType: 'Product Quality Review (PQR)',
            categoryLabel: 'APQR / PQR',
            folderPattern: 'QMS / PQR / {product} / {year}',
            defaultDepartment: 'Quality Assurance',
            suggestedTags: ['APQR', 'PQR', 'QualityAssurance']
          },
          {
            ruleName: 'Engineering SOP',
            prefix: 'SOP/EN/',
            priority: 10,
            keywords: ['engineering sop', 'sop-en', 'sop/en', 'calibration sop', 'hvac sop', 'preventive maintenance sop'],
            documentType: 'Standard Operating Procedure (SOP)',
            categoryLabel: 'Engineering SOP',
            folderPattern: 'SOPs / Engineering SOP',
            defaultDepartment: 'Engineering',
            suggestedTags: ['SOP', 'Engineering', 'Maintenance']
          },
          {
            ruleName: 'BMR',
            prefix: 'BMR',
            priority: 15,
            keywords: ['batch manufacturing record', 'bmr', 'master batch record'],
            documentType: 'Batch Manufacturing Record (BMR)',
            categoryLabel: 'BMR',
            folderPattern: 'BMR / {product} / {year}',
            defaultDepartment: 'Production',
            suggestedTags: ['BMR', 'Manufacturing', 'BatchRecord']
          },
          {
            ruleName: 'BPR',
            prefix: 'BPR',
            priority: 15,
            keywords: ['batch packaging record', 'bpr', 'packaging record'],
            documentType: 'Batch Packaging Record (BPR)',
            categoryLabel: 'BPR',
            folderPattern: 'BPR / {product} / {year}',
            defaultDepartment: 'Production',
            suggestedTags: ['BPR', 'Packaging', 'BatchRecord']
          },
          {
            ruleName: 'Validation Protocol / Report',
            prefix: 'VAL',
            priority: 20,
            keywords: ['validation protocol', 'cleaning validation', 'process validation', 'qualification'],
            documentType: 'Validation Protocol / Report',
            categoryLabel: 'Validation',
            folderPattern: 'Validation / {dept} / {year}',
            defaultDepartment: 'Quality Assurance',
            suggestedTags: ['Validation', 'Qualification', 'AuditReady']
          },
          {
            ruleName: 'Specification (SPEC)',
            prefix: 'SPEC',
            priority: 20,
            keywords: ['specification', 'finished product specification', 'raw material specification'],
            documentType: 'Specification (SPEC)',
            categoryLabel: 'Specification',
            folderPattern: 'Specifications / {product}',
            defaultDepartment: 'Quality Control',
            suggestedTags: ['Specification', 'QC', 'ReleaseTesting']
          },
          {
            ruleName: 'STP (Standard Testing Procedure)',
            prefix: 'STP',
            priority: 20,
            keywords: ['standard testing procedure', 'stp', 'analytical method'],
            documentType: 'STP',
            categoryLabel: 'STP',
            folderPattern: 'STP / {dept}',
            defaultDepartment: 'Quality Control',
            suggestedTags: ['STP', 'HPLC', 'QC']
          },
          {
            ruleName: 'Logbook',
            prefix: 'LOG',
            priority: 25,
            keywords: ['logbook', 'equipment log', 'cleaning log'],
            documentType: 'Logbook',
            categoryLabel: 'Logbook',
            folderPattern: 'Logbooks / {dept}',
            defaultDepartment: 'Quality Control',
            suggestedTags: ['Logbook', 'Equipment']
          },
          {
            ruleName: 'Deviation Report',
            prefix: 'DEV',
            priority: 25,
            keywords: ['deviation investigation', 'deviation report', 'non-conformance'],
            documentType: 'Deviation Report',
            categoryLabel: 'Deviation',
            folderPattern: 'Quality Assurance / Deviations / {year}',
            defaultDepartment: 'Quality Assurance',
            suggestedTags: ['Deviation', 'Incident', 'QMS']
          },
          {
            ruleName: 'Change Control',
            prefix: 'CC',
            priority: 25,
            keywords: ['change control'],
            documentType: 'Change Control',
            categoryLabel: 'Change Control',
            folderPattern: 'Quality Assurance / Change Control / {year}',
            defaultDepartment: 'Quality Assurance',
            suggestedTags: ['ChangeControl', 'QMS']
          },
          {
            ruleName: 'CAPA',
            prefix: 'CAPA',
            priority: 25,
            keywords: ['corrective and preventive action', 'capa'],
            documentType: 'CAPA',
            categoryLabel: 'CAPA',
            folderPattern: 'Quality Assurance / CAPA / {year}',
            defaultDepartment: 'Quality Assurance',
            suggestedTags: ['CAPA', 'QMS']
          },
          {
            ruleName: 'Training Record',
            prefix: 'TRN',
            priority: 30,
            keywords: ['training record', 'qualification training'],
            documentType: 'Training Record',
            categoryLabel: 'Training Record',
            folderPattern: 'Training / {dept} / {year}',
            defaultDepartment: 'Quality Assurance',
            suggestedTags: ['Training', 'Qualification']
          }
        ])
      );
    }

    if (ruleCount > 0) {
      const hasPqrRule = await ClassificationRule.exists({ ruleName: 'Product Quality Review (PQR)' });
      if (!hasPqrRule) {
        tasks.push(
          ClassificationRule.create({
            ruleName: 'Product Quality Review (PQR)',
            prefix: 'PQR',
            priority: 12,
            keywords: ['annual product quality review', 'product quality review', 'apqr', 'pqr no', 'pqr report'],
            documentType: 'Product Quality Review (PQR)',
            categoryLabel: 'APQR / PQR',
            folderPattern: 'QMS / PQR / {product} / {year}',
            defaultDepartment: 'Quality Assurance',
            suggestedTags: ['APQR', 'PQR', 'QualityAssurance']
          })
        );
      }
    }

    if (catCount === 0) {
      tasks.push(
        BatchCategory.insertMany([
          {
            name: 'Commercial',
            code: 'COM',
            detectionKeywords: ['commercial batch', 'commercial', 'routine production', 'marketed batch'],
            isPermanentDefault: false,
            description: 'Routine commercial market supply batches (standard 6–10 year retention)'
          },
          {
            name: 'Validation',
            code: 'VAL',
            detectionKeywords: ['validation batch', 'pv batch', 'process validation', 'exhibit validation', 'ppq batch'],
            isPermanentDefault: true,
            description: 'Process Validation / PPQ batches retained permanently'
          },
          {
            name: 'Exhibit',
            code: 'EXH',
            detectionKeywords: ['exhibit batch', 'submission batch', 'registration batch'],
            isPermanentDefault: true,
            description: 'Regulatory dossier exhibit & registration batches'
          },
          {
            name: 'Stability',
            code: 'STB',
            detectionKeywords: ['stability batch', 'stability study', 'ich stability'],
            isPermanentDefault: false,
            description: 'Long-term, intermediate and accelerated stability batches'
          },
          {
            name: 'Clinical',
            code: 'CLN',
            detectionKeywords: ['clinical batch', 'clinical trial', 'phase i', 'phase ii', 'phase iii'],
            isPermanentDefault: true,
            description: 'Clinical investigational medicinal product (IMP) batches'
          },
          {
            name: 'R&D',
            code: 'RND',
            detectionKeywords: ['r&d batch', 'development batch', 'trial batch', 'lab scale', 'feasibility'],
            isPermanentDefault: false,
            description: 'Research & formulation development trial records'
          }
        ])
      );
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  } catch (err) {
    console.warn('[MasterDefaults] Initialization note:', err.message);
  }
};
