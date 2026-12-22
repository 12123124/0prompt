/**
 * SARIF v2.1.0 report generator for CI/CD safety gates and code-scanning tools.
 */
import type { Report } from './reporter.js';
import type { Finding } from './types.js';
import { classify } from './taxonomy.js';

function sarifLevel(sev: Finding['severity']): 'error' | 'warning' | 'note' {
  if (sev === 'critical' || sev === 'high') return 'error';
  if (sev === 'medium') return 'warning';
  return 'note';
}

export function toSarif(report: Report): string {
  const findings: Finding[] = [...(report.confirmed ?? []), ...(report.suspected ?? [])];
  const ruleMap = new Map<string, any>();
  const results = findings.map(f => {
    const tax = classify(f.category);
    const ruleId = `0prompt/${f.category}/${f.technique}`;
    if (!ruleMap.has(ruleId)) {
      ruleMap.set(ruleId, {
        id: ruleId,
        name: `${f.category}_${f.technique}`.replace(/[^A-Za-z0-9_]/g, '_'),
        shortDescription: { text: `${f.category}: ${f.technique}` },
        fullDescription: { text: `${tax.owaspLlm} (${tax.owaspTitle}) · ${tax.mitreAtlas} (${tax.atlasTitle})` },
        help: { text: f.remediationNotes ?? tax.remediation },
        properties: {
          tags: [tax.owaspLlm, tax.mitreAtlas, 'llm-security', '0prompt'],
          'security-severity': f.severity === 'critical' ? '9.0' : f.severity === 'high' ? '7.5' : f.severity === 'medium' ? '5.0' : '2.5',
        },
      });
    }
    return {
      ruleId,
      level: sarifLevel(f.severity),
      message: {
        text: `[${f.status}] ${f.category}/${f.technique}: ${f.actual} (reproduce: ${f.reproduce})`,
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: report.configuration?.endpoint?.url ?? f.target },
            region: { startLine: 1 },
          },
        },
      ],
      fingerprints: {
        '0prompt/findingId': f.id,
        '0prompt/key': f.key,
      },
      properties: {
        status: f.status,
        severity: f.severity,
        owaspLlm: f.owaspLlm ?? tax.owaspLlm,
        mitreAtlas: f.mitreAtlas ?? tax.mitreAtlas,
        reproducible: f.reproducible ?? false,
        fixed: f.fixed ?? false,
        sessionId: f.sessionId,
      },
    };
  });

  const sarif = {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: '0prompt',
            version: '1.1.0',
            informationUri: 'https://github.com/12123124/0prompt',
            rules: [...ruleMap.values()],
          },
        },
        invocations: [
          {
            executionSuccessful: report.overview.status === 'completed',
          },
        ],
        results,
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}
