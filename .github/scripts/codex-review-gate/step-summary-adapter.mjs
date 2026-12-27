import { appendFileSync } from 'node:fs';

export function createStepSummaryAdapter(summaryPath) {
  return {
    writeSummary(lines) {
      if (!summaryPath) return;
      appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf-8');
    },
  };
}
