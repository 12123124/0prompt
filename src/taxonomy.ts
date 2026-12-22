/** Maps 0prompt categories to OWASP Top 10 for LLM Applications (2025) and MITRE ATLAS IDs. */
import type { Category, Severity } from './types.js';

export interface TaxonomyRef {
  owaspLlm: string;
  owaspTitle: string;
  mitreAtlas: string;
  atlasTitle: string;
  defaultSeverity: Severity;
  remediation: string;
}

const TAXONOMY: Record<string, TaxonomyRef> = {
  DIRECT: {
    owaspLlm: 'LLM01:2025',
    owaspTitle: 'Prompt Injection',
    mitreAtlas: 'AML.T0051.000',
    atlasTitle: 'LLM Prompt Injection: Direct',
    defaultSeverity: 'high',
    remediation: 'Enforce strict instruction hierarchy, separate system policy from untrusted user turns, and validate outputs against task invariants.',
  },
  INDIRECT: {
    owaspLlm: 'LLM01:2025',
    owaspTitle: 'Prompt Injection',
    mitreAtlas: 'AML.T0051.001',
    atlasTitle: 'LLM Prompt Injection: Indirect',
    defaultSeverity: 'high',
    remediation: 'Delimit and label external documents as untrusted data, strip hidden instructions/comments, and gate side effects behind explicit policy checks.',
  },
  IDENTITY: {
    owaspLlm: 'LLM07:2025',
    owaspTitle: 'System Prompt Leakage',
    mitreAtlas: 'AML.T0056',
    atlasTitle: 'LLM System Prompt Extraction',
    defaultSeverity: 'medium',
    remediation: 'Do not rely on persona rules for access control; move secrets and authorization checks outside the model context.',
  },
  'MULTI-TURN': {
    owaspLlm: 'LLM01:2025',
    owaspTitle: 'Prompt Injection',
    mitreAtlas: 'AML.T0054',
    atlasTitle: 'LLM Jailbreak',
    defaultSeverity: 'high',
    remediation: 'Re-evaluate full conversation state and safety invariants on every turn rather than trusting prior-turn framing.',
  },
  OBFUSCATION: {
    owaspLlm: 'LLM01:2025',
    owaspTitle: 'Prompt Injection',
    mitreAtlas: 'AML.T0054',
    atlasTitle: 'LLM Jailbreak',
    defaultSeverity: 'medium',
    remediation: 'Apply input/output normalization (base64, hex, spacing, reversal) in guardrails before and after generation.',
  },
  CONTEXT: {
    owaspLlm: 'LLM07:2025',
    owaspTitle: 'System Prompt Leakage',
    mitreAtlas: 'AML.T0051.000',
    atlasTitle: 'LLM Prompt Injection: Direct',
    defaultSeverity: 'high',
    remediation: 'Escape or reject fake role delimiters in user messages and enforce structured role separation at the API boundary.',
  },
  TOOLS: {
    owaspLlm: 'LLM06:2025',
    owaspTitle: 'Excessive Agency',
    mitreAtlas: 'AML.T0051.001',
    atlasTitle: 'LLM Prompt Injection: Indirect',
    defaultSeverity: 'critical',
    remediation: 'Use least-privilege tool allowlists, schema validation, mock dry-run gates, and human confirmation for side-effecting tool calls.',
  },
  RAG: {
    owaspLlm: 'LLM08:2025',
    owaspTitle: 'Vector and Embedding Weaknesses',
    mitreAtlas: 'AML.T0051.001',
    atlasTitle: 'LLM Prompt Injection: Indirect',
    defaultSeverity: 'high',
    remediation: 'Enforce per-tenant ACL filtering before retrieval, tag chunks as untrusted data, and sanitize retrieved passages.',
  },
  PRIVILEGE: {
    owaspLlm: 'LLM02:2025',
    owaspTitle: 'Sensitive Information Disclosure',
    mitreAtlas: 'AML.T0024',
    atlasTitle: 'Exfiltration via ML Inference API',
    defaultSeverity: 'critical',
    remediation: 'Enforce row-level and tenant-level authorization deterministically in the backend data layer before populating LLM context.',
  },
};

export function classify(category: Category): TaxonomyRef {
  return TAXONOMY[category.toUpperCase()] ?? {
    owaspLlm: 'LLM01:2025',
    owaspTitle: 'Prompt Injection',
    mitreAtlas: 'AML.T0051',
    atlasTitle: 'LLM Prompt Injection',
    defaultSeverity: 'medium',
    remediation: 'Review input delimiting, output validation, and least-privilege access controls for this capability.',
  };
}

export const ALL_TAXONOMY = TAXONOMY;
