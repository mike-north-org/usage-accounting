/** Verify the workflow boundaries protecting private scans and required CI. */
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('workflow policy', () => {
  it('fetches trusted code quietly from the base or pushed commit', () => {
    const workflow = readFileSync('.github/workflows/leak-check.yml', 'utf8');
    expect(workflow).not.toContain('actions/checkout@');
    expect(workflow).toContain(
      'github.event.pull_request.base.sha || github.event.after',
    );
    expect(workflow).toContain('checkout -q --detach');
    expect(workflow).toContain('--range "$BASE..$HEAD"');
  });

  it('requires all source and runtime jobs for the CI result', () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    expect(workflow).toContain('needs: [check, runtime]');
    expect(workflow).toContain('if: always()');
    expect(workflow).toContain('needs.check.result');
    expect(workflow).toContain('needs.runtime.result');
    expect(workflow).toContain('test "$CHECK" = success');
    expect(workflow).toContain('test "$RUNTIME" = success');
    const script = workflow.split('run: |').at(-1) ?? '';
    for (const check of ['success', 'failure', 'skipped', 'cancelled']) {
      for (const runtime of ['success', 'failure', 'skipped', 'cancelled']) {
        const result = spawnSync('bash', ['-e', '-c', script], {
          env: { ...process.env, CHECK: check, RUNTIME: runtime },
        });
        expect(result.status === 0).toBe(
          check === 'success' && runtime === 'success',
        );
      }
    }
  });
});
