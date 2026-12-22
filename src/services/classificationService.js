import ClassificationRule from '../models/ClassificationRule.js';
import { ensureMasterDefaults } from './masterDefaultsService.js';

const DOMAIN_AUTO_TAGS = [
  { tag: '#cleaning', keywords: ['cleaning', 'sanitisation', 'sanitization', 'cip', 'swab'] },
  { tag: '#HPLC', keywords: ['hplc', 'chromatography', 'uv', 'assay'] },
  { tag: '#granulation', keywords: ['granulation', 'rmg', 'fluid bed dryer', 'fbd', 'dry mix'] },
  { tag: '#stability', keywords: ['stability', 'chamber', 'ich', 'humidity'] },
  { tag: '#packaging', keywords: ['blister', 'carton', 'packaging', 'line clearance', 'label'] },
  { tag: '#sterile', keywords: ['aseptic', 'sterile', 'autoclave', 'vial', 'laminar'] },
  { tag: '#calibration', keywords: ['calibration', 'qualification', 'iq/oq/pq'] }
];

const extractDomainTags = (combinedLower) => {
  const tags = [];
  for (const entry of DOMAIN_AUTO_TAGS) {
    if (entry.keywords.some((kw) => combinedLower.includes(kw))) {
      tags.push(entry.tag);
    }
  }
  return tags;
};

const interpolateFolderPattern = (pattern, { product, year, department, documentType }) => {
  const resolvedProduct = (product || '').trim() || 'General Product';
  const resolvedYear = (year || '').toString().trim() || String(new Date().getFullYear());
  const resolvedDept = (department || '').trim() || 'Quality Assurance';
  const resolvedType = (documentType || '').trim() || 'General';

  return (pattern || '{type} / {dept}')
    .replace(/\{product\}/gi, resolvedProduct)
    .replace(/\{year\}/gi, resolvedYear)
    .replace(/\{dept\}/gi, resolvedDept)
    .replace(/\{department\}/gi, resolvedDept)
    .replace(/\{type\}/gi, resolvedType)
    .replace(/\s+\/\s+/g, ' / ')
    .trim();
};

/**
 * Synchronous rule-based fallback classifier (preserves legacy callers)
 */
export const classifyDocument = ({ documentNumber = '', title = '', text = '', department = '', product = '', year = '' }) => {
  const combined = `${documentNumber} ${title} ${text} ${department}`.toLowerCase();
  const docNoUpper = (documentNumber || '').toUpperCase().replace(/-/g, '/');

  let documentType = 'Unclassified';
  let folder = 'Unclassified – Needs Review';
  let category = 'Needs Review';
  let suggestedTags = ['GxP', ...extractDomainTags(combined)];
  let confidence = 0.45;
  let matchedRuleName = null;

  if (docNoUpper.startsWith('HO') || docNoUpper.startsWith('HND') || combined.includes('handover note') || combined.includes('custody handover')) {
    documentType = 'Custody Handover Note';
    folder = 'Custody & Handovers';
    category = 'Physical Custody';
    suggestedTags.push('Handover', 'ChainOfCustody');
    confidence = 0.95;
    matchedRuleName = 'Handover Note';
  } else if (docNoUpper.includes('/PQR/') || docNoUpper.startsWith('PQR') || docNoUpper.startsWith('APQR') || combined.includes('product quality review') || combined.includes('apqr')) {
    documentType = 'Product Quality Review (PQR)';
    folder = interpolateFolderPattern('QMS / PQR / {product} / {year}', { product, year, department, documentType });
    category = 'APQR / PQR';
    suggestedTags.push('APQR', 'PQR', 'QualityAssurance');
    confidence = 0.96;
    matchedRuleName = 'Product Quality Review (PQR)';
  } else if (docNoUpper.startsWith('BMR') || (combined.includes('batch manufacturing') && !combined.includes('procedure for'))) {
    documentType = 'Batch Manufacturing Record (BMR)';
    folder = interpolateFolderPattern('BMR / {product} / {year}', { product, year, department, documentType });
    category = 'BMR';
    suggestedTags.push('BMR', 'Manufacturing');
    confidence = 0.95;
    matchedRuleName = 'BMR';
  } else if (docNoUpper.startsWith('BPR') || (combined.includes('batch packaging') && !combined.includes('procedure for'))) {
    documentType = 'Batch Packaging Record (BPR)';
    folder = interpolateFolderPattern('BPR / {product} / {year}', { product, year, department, documentType });
    category = 'BPR';
    suggestedTags.push('BPR', 'Packaging');
    confidence = 0.95;
    matchedRuleName = 'BPR';
  } else if (docNoUpper.startsWith('SPEC') || (combined.includes('specification') && !combined.includes('procedure'))) {
    documentType = 'Specification (SPEC)';
    folder = interpolateFolderPattern('Specifications / {product}', { product, year, department, documentType });
    category = 'Specification';
    suggestedTags.push('Specification', 'QC');
    confidence = 0.92;
    matchedRuleName = 'Specification';
  } else if (docNoUpper.startsWith('VAL') || combined.includes('validation protocol')) {
    documentType = 'Validation Protocol / Report';
    folder = interpolateFolderPattern('Validation / {dept} / {year}', { product, year, department, documentType });
    category = 'Validation';
    suggestedTags.push('Validation', 'Qualification');
    confidence = 0.92;
    matchedRuleName = 'Validation';
  } else if (docNoUpper.startsWith('STP') || combined.includes('standard testing procedure')) {
    documentType = 'STP';
    folder = interpolateFolderPattern('STP / {dept}', { product, year, department, documentType });
    category = 'STP';
    suggestedTags.push('STP', 'QC');
    confidence = 0.92;
    matchedRuleName = 'STP';
  } else if (docNoUpper.startsWith('CAPA') || combined.includes('corrective and preventive action')) {
    documentType = 'CAPA';
    folder = interpolateFolderPattern('Quality Assurance / CAPA / {year}', { product, year, department, documentType });
    category = 'CAPA';
    suggestedTags.push('CAPA', 'QMS');
    confidence = 0.92;
    matchedRuleName = 'CAPA';
  } else if (docNoUpper.startsWith('DEV') || combined.includes('deviation investigation') || combined.includes('non-conformance')) {
    documentType = 'Deviation Report';
    folder = interpolateFolderPattern('Quality Assurance / Deviations / {year}', { product, year, department, documentType });
    category = 'Deviation';
    suggestedTags.push('Deviation', 'QMS');
    confidence = 0.90;
    matchedRuleName = 'Deviation';
  } else if (docNoUpper.startsWith('CC') || combined.includes('change control')) {
    documentType = 'Change Control';
    folder = interpolateFolderPattern('Quality Assurance / Change Control / {year}', { product, year, department, documentType });
    category = 'Change Control';
    suggestedTags.push('ChangeControl', 'QMS');
    confidence = 0.90;
    matchedRuleName = 'Change Control';
  } else if (docNoUpper.startsWith('LOG') || combined.includes('logbook')) {
    documentType = 'Logbook';
    folder = interpolateFolderPattern('Logbooks / {dept}', { product, year, department, documentType });
    category = 'Logbook';
    suggestedTags.push('Logbook');
    confidence = 0.90;
    matchedRuleName = 'Logbook';
  } else if (docNoUpper.startsWith('SOP/QA') || (docNoUpper.startsWith('SOP') && (department || '').toLowerCase().includes('assurance'))) {
    documentType = 'Standard Operating Procedure (SOP)';
    folder = 'SOPs / QA SOP';
    category = 'QA SOP';
    suggestedTags.push('SOP', 'QA');
    confidence = 0.95;
    matchedRuleName = 'QA SOP';
  } else if (docNoUpper.startsWith('SOP/IT')) {
    documentType = 'Standard Operating Procedure (SOP)';
    folder = 'SOPs / IT SOP';
    category = 'IT SOP';
    suggestedTags.push('SOP', 'IT');
    confidence = 0.95;
    matchedRuleName = 'IT SOP';
  } else if (docNoUpper.startsWith('SOP/PRD') || (docNoUpper.startsWith('SOP') && (department || '').toLowerCase().includes('production'))) {
    documentType = 'Standard Operating Procedure (SOP)';
    folder = 'SOPs / Production SOP';
    category = 'Production SOP';
    suggestedTags.push('SOP', 'Production');
    confidence = 0.95;
    matchedRuleName = 'Production SOP';
  } else if (docNoUpper.startsWith('SOP/QC') || (docNoUpper.startsWith('SOP') && (department || '').toLowerCase().includes('control'))) {
    documentType = 'Standard Operating Procedure (SOP)';
    folder = 'SOPs / QC SOP';
    category = 'QC SOP';
    suggestedTags.push('SOP', 'QC');
    confidence = 0.95;
    matchedRuleName = 'QC SOP';
  } else if (docNoUpper.startsWith('SOP') || combined.includes('standard operating procedure')) {
    documentType = 'Standard Operating Procedure (SOP)';
    folder = 'SOPs / General SOP';
    category = 'SOP';
    suggestedTags.push('SOP');
    confidence = 0.88;
    matchedRuleName = 'General SOP';
  }

  if (department) {
    suggestedTags.push(department.replace(/\s+/g, ''));
  }

  return {
    documentType,
    folder,
    category,
    matchedRuleName,
    isUnclassified: folder === 'Unclassified – Needs Review',
    suggestedTags: [...new Set(suggestedTags)],
    confidenceScore: confidence,
    engine: 'rule_based_classifier_v2'
  };
};

/**
 * Dynamic Database-Driven Classification Engine (reads ClassificationRule collection by priority)
 */
export const classifyDocumentDynamic = async ({
  documentNumber = '',
  title = '',
  text = '',
  department = '',
  product = '',
  year = ''
}) => {
  await ensureMasterDefaults();
  const rules = await ClassificationRule.find({ isActive: true }).sort({ priority: 1, createdAt: 1 }).lean();

  const docNoClean = (documentNumber || '').trim().toUpperCase();
  const docNoSlash = docNoClean.replace(/-/g, '/');
  const headerLower = `${documentNumber} ${title} ${department}`.toLowerCase();
  const coverTextLower = (text || '').slice(0, 1200).toLowerCase();
  const domainTags = extractDomainTags(`${headerLower} ${coverTextLower}`);

  // Direct high-confidence check for PQR / APQR or Custody Handover when DB rules only have generic matches
  let bestMatch = null;

  for (const rule of rules) {
    const prefix = (rule.prefix || '').trim().toUpperCase();
    const prefixSlash = prefix.replace(/-/g, '/');
    const prefixLower = prefix.toLowerCase();

    const docCodeDirectMatch = prefix && (
      docNoClean.startsWith(prefix) ||
      docNoSlash.startsWith(prefixSlash) ||
      (prefixSlash.length >= 3 && docNoSlash.includes(`/${prefixSlash}`))
    );
    const titlePrefixMention = prefixLower && headerLower.includes(prefixLower);

    const keywords = Array.isArray(rule.keywords) ? rule.keywords : [];
    let headerKeywordHits = 0;
    let bodyKeywordHits = 0;

    for (const kw of keywords) {
      const k = (kw || '').trim().toLowerCase();
      if (!k) continue;
      if (headerLower.includes(k)) headerKeywordHits += 1;
      else if (coverTextLower.includes(k)) bodyKeywordHits += 1;
    }

    if (!docCodeDirectMatch && !titlePrefixMention && headerKeywordHits === 0 && bodyKeywordHits === 0) {
      continue;
    }

    let score = 0;
    if (docCodeDirectMatch) score += 120;
    else if (titlePrefixMention) score += 45;
    score += headerKeywordHits * 55;
    score += bodyKeywordHits * 15;
    if (department && rule.defaultDepartment && department.toLowerCase() === rule.defaultDepartment.toLowerCase()) {
      score += 12;
    }

    if (
      !bestMatch ||
      score > bestMatch.score ||
      (score === bestMatch.score && (rule.priority || 100) < (bestMatch.rule.priority || 100))
    ) {
      bestMatch = { rule, score, docCodeDirectMatch };
    }
  }

  if (bestMatch) {
    const { rule, docCodeDirectMatch, score } = bestMatch;
    const resolvedDept = department || rule.defaultDepartment || 'Quality Assurance';
    const resolvedFolder = interpolateFolderPattern(rule.folderPattern, {
      product,
      year,
      department: resolvedDept,
      documentType: rule.documentType
    });

    const mergedTags = [
      'GxP',
      ...(rule.suggestedTags || []),
      ...domainTags,
      ...(resolvedDept ? [resolvedDept.replace(/\s+/g, '')] : [])
    ];

    return {
      documentType: rule.documentType,
      folder: resolvedFolder,
      category: rule.categoryLabel || rule.ruleName,
      department: resolvedDept,
      matchedRuleId: rule._id,
      matchedRuleName: rule.ruleName,
      isUnclassified: false,
      suggestedTags: [...new Set(mergedTags)],
      confidenceScore: docCodeDirectMatch || score >= 100 ? 0.96 : score >= 55 ? 0.89 : 0.76,
      engine: 'dynamic_classification_rules_v2'
    };
  }

  // Fallback to Unclassified queue when no rule matches (PDF Slide 13)
  return {
    documentType: 'Unclassified Document',
    folder: 'Unclassified – Needs Review',
    category: 'Unclassified',
    department: department || 'Quality Assurance',
    matchedRuleId: null,
    matchedRuleName: null,
    isUnclassified: true,
    suggestedTags: [...new Set(['NeedsReview', ...domainTags])],
    confidenceScore: 0.4,
    engine: 'dynamic_classification_rules_v1'
  };
};

/**
 * Test a draft or saved classification rule against sample text (PDF Slide 14)
 */
export const testClassificationSample = ({ prefix = '', keywords = [], folderPattern = '', documentType = '', defaultDepartment = 'Production' }, sampleText = '') => {
  const sample = (sampleText || '').trim();
  const sampleLower = sample.toLowerCase();
  const sampleUpper = sample.toUpperCase();

  const prefixUpper = (prefix || '').trim().toUpperCase();
  const kwList = Array.isArray(keywords)
    ? keywords
    : String(keywords || '').split(',').map((s) => s.trim()).filter(Boolean);

  const prefixMatched = Boolean(prefixUpper && sampleUpper.includes(prefixUpper));
  const matchedKeywords = kwList.filter((kw) => kw && sampleLower.includes(kw.toLowerCase()));
  const matched = prefixMatched || matchedKeywords.length > 0;

  // Extract heuristic product / year from sample text (e.g. "Paracetamol 500mg Tablets – 26A003")
  const yearMatch = sample.match(/\b(20\d{2})\b/);
  const batchYrMatch = !yearMatch ? sample.match(/\b(\d{2})[A-Z]\d{3}\b/) : null;
  const inferredYear = yearMatch ? yearMatch[1] : (batchYrMatch ? `20${batchYrMatch[1]}` : String(new Date().getFullYear()));

  const segments = sample.split(/[–—\-|]/).map((s) => s.trim()).filter(Boolean);
  let inferredProduct = '';
  const prodMatch = sample.match(/([A-Z][a-zA-Z]+(?:\s+\d+\s*(?:mg|ml|mcg|g))?(?:\s+(?:Tablets|Capsules|Injection|Syrup|Suspension))?)/);
  if (segments.length >= 2 && segments[1].length >= 4 && !/^\d/.test(segments[1])) {
    inferredProduct = segments[1].replace(/\s+(Tablets|Capsules)$/i, '').trim();
  } else if (prodMatch) {
    inferredProduct = prodMatch[1];
  }

  const resolvedFolder = interpolateFolderPattern(folderPattern || '{type} / {dept}', {
    product: inferredProduct,
    year: inferredYear,
    department: defaultDepartment,
    documentType: documentType || prefix || 'Record'
  });

  return {
    matched,
    prefixMatched,
    matchedKeywords,
    inferredProduct,
    inferredYear,
    resolvedFolder,
    autoTags: extractDomainTags(sampleLower)
  };
};
