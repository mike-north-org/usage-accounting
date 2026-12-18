/** Exercises the scanner against synthetic content and commit messages. */
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { loadDenylist, scan } from '../leak-check.ts';

describe('leak scanner', () => {
  it('declares the compiler range used by packed-consumer checks', () => {
    const manifest = JSON.parse(
      readFileSync('packages/core/package.json', 'utf8'),
    ) as { devDependencies?: { typescript?: string } };
    expect(manifest.devDependencies?.typescript).toBe('~6.0.0');
  });
  it('rejects duplicate archive members before extraction', () => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-test-'));
    try {
      writeFileSync(join(dir, 'sample'), 'synthetic');
      const archive = join(dir, 'sample.tgz');
      execFileSync('tar', ['-czf', archive, '-C', dir, 'sample', 'sample']);
      const result = spawnSync(
        'python3',
        ['scripts/validate-archive.py', archive],
        { encoding: 'utf8' },
      );
      expect(result.status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rejects an explicitly configured missing denylist file', () => {
    expect(() =>
      loadDenylist({
        LEAK_DENYLIST_FILE: join(tmpdir(), 'missing-pattern-file-test'),
      }),
    ).toThrow();
  });

  it.skipIf(Number(process.versions.node.split('.')[0]) < 24)(
    'scans plain directory contents',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'plain-scan-'));
      try {
        writeFileSync(join(dir, 'sample'), ['person', 'host'].join('@'));
        writeFileSync(join(dir, 'patterns'), '');
        const result = spawnSync(
          process.execPath,
          ['scripts/leak-check.ts', '--files', dir],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              LEAK_DENYLIST: '',
              LEAK_DENYLIST_FILE: join(dir, 'patterns'),
              LEAK_DENYLIST_OPTIONAL: '1',
            },
          },
        );
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('email');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it('allows only a reviewed exact value and path, never a denylist match', () => {
    const value = ['person', 'host'].join('@');
    const rules = [{ path: 'fixture', rule: 'email', value }];
    expect(scan(value, 'fixture', [], rules)).toEqual([]);
    expect(scan(value, 'other', [], rules)).toContain('other:1: email');
    expect(scan(value, 'fixture', [new RegExp(value)], rules)).toContain(
      'fixture:1: private-denylist #1',
    );
  });
  it('does not honor inline markers and finds addresses followed by punctuation', () => {
    expect(
      scan(
        ['person', 'private.test. leak-check: allow email'].join('@'),
        'fixture',
        [],
      ),
    ).toContain('fixture:1: email');
    expect(scan(['10', '1', '2', '3', ''].join('.'), 'fixture', [])).toContain(
      'fixture:1: private-ipv4',
    );
    expect(scan(['fd00', '', '1.'].join(':'), 'fixture', [])).toContain(
      'fixture:1: private-ipv6',
    );
    expect(scan('fd00:1', 'fixture', [])).toEqual([]);
  });
  it('distinguishes package specifiers from single-label mailboxes', () => {
    for (const text of [
      'name@1.2.3',
      '@scope/name@^1',
      'name@workspace:*',
      'actions/checkout@v7',
    ])
      expect(scan(text, 'fixture', [])).toEqual([]);
    for (const text of [
      ['person', 'host'].join('@'),
      ['person', 'v7'].join('@'),
    ])
      expect(scan(text, 'fixture', [])).toContain('fixture:1: email');
  });

  it('detects quoted home paths with spaces without matching ordinary quoted text', () => {
    for (const text of [
      ['"', 'Users/Some Name/file"'].join('/'),
      ['"', 'Users/Some Name"'].join('/'),
    ])
      expect(scan(text, 'fixture', [])).toContain('fixture:1: home-path');
    for (const text of ['"/Users"', '"/public/Some Name/file"'])
      expect(scan(text, 'fixture', [])).toEqual([]);
  });
  it('enforces exact exceptions and validates address boundaries', () => {
    const ip = ['10', '2', '3', '4'].join('.');
    expect(
      scan(`${ip} leak-check: allow private-ipv4-extra`, 'fixture', []),
    ).toContain('fixture:1: private-ipv4');
    expect(
      scan('10.999.2.3 110.2.3.4 2001:db8:fd12::1', 'fixture', []),
    ).toEqual([]);
    expect(scan(['person', 'intranet'].join('@'), 'fixture', [])).toContain(
      'fixture:1: email',
    );
    expect(
      scan(['noreply', 'private.test'].join('@'), 'fixture', []),
    ).toContain('fixture:1: email');
    expect(scan('SHA256:' + 'a'.repeat(43), 'fixture', [])).toContain(
      'fixture:1: fingerprint',
    );
  });

  it('does not honor markers in commit messages', () => {
    const value = ['person', 'intranet'].join('@');
    expect(scan(`${value} leak-check: allow email`, 'commit', [])).toContain(
      'commit:1: email',
    );
  });
  it('detects private network, identity, path and fingerprint values', () => {
    const samples: [string, string][] = [
      ['private-ipv4', ['10', '1', '2', '3'].join('.')],
      ['private-ipv6', ['fd12', '', '1'].join(':')],
      ['email', ['person', 'private.test'].join('@')],
      ['home-path', ['', 'Users', 'person', 'file'].join('/')],
      ['fingerprint', 'a'.repeat(64)],
    ];
    for (const [rule, value] of samples) {
      expect(scan(value, 'fixture', [])).toContain(`fixture:1: ${rule}`);
    }
  });

  it('accepts public examples and GitHub no-reply addresses', () => {
    expect(scan(['test', 'example.com'].join('@'), 'fixture', [])).toEqual([]);
    expect(
      scan(['user', 'users.noreply.github.com'].join('@'), 'fixture', []),
    ).toEqual([]);
    expect(scan('172.15.1.1 172.32.1.1 2001:db8::1', 'fixture', [])).toEqual(
      [],
    );
  });

  it('covers address ranges, paths and email exceptions', () => {
    const cases: [string, string][] = [
      ['private-ipv4', ['172', '16', '0', '1'].join('.')],
      ['private-ipv4', ['172', '31', '0', '1'].join('.')],
      ['private-ipv4', ['192', '168', '0', '1'].join('.')],
      ['private-ipv6', ['fc00', '', '1'].join(':')],
      ['home-path', ['', 'home', 'person', 'file'].join('/')],
      ['home-path', ['C:', 'Users', 'person', 'file'].join('\\')],
    ];
    for (const [rule, value] of cases)
      expect(scan(value, 'fixture', [])).toContain(`fixture:1: ${rule}`);
    for (const domain of ['example.com', 'example.org', 'example.net'])
      expect(scan(['test', domain].join('@'), 'fixture', [])).toEqual([]);
    expect(scan(['noreply', 'private.test'].join('@'), 'fixture', [])).toEqual([
      'fixture:1: email',
    ]);
    expect(scan('a'.repeat(40), 'fixture', [])).toEqual([]);
  });

  it('honors rule-specific allowances but never allows private entries', () => {
    const value = ['10', '1', '2', '3'].join('.');
    expect(
      scan(`${value} leak-check: allow private-ipv4`, 'fixture', [
        new RegExp(value),
      ]),
    ).toEqual(['fixture:1: private-ipv4', 'fixture:1: private-denylist #1']);
  });

  it('reports commit labels without disclosing private matches', () => {
    const secret = ['made', 'up', 'name'].join('-');
    const findings = scan(secret, 'commit abc', [new RegExp(secret)]);
    expect(findings).toEqual(['commit abc:1: private-denylist #1']);
    expect(findings.join()).not.toContain(secret);
  });

  it('loads patterns from the environment and a private file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'leak-test-'));
    try {
      const file = join(dir, 'patterns');
      writeFileSync(file, '# ignored\nsecond-pattern\n');
      const patterns = loadDenylist({
        LEAK_DENYLIST: 'first-pattern',
        LEAK_DENYLIST_FILE: file,
      });
      expect(scan('FIRST-PATTERN second-pattern', 'fixture', patterns)).toEqual(
        ['fixture:1: private-denylist #1', 'fixture:1: private-denylist #2'],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(Number(process.versions.node.split('.')[0]) < 24)(
    'scans a real commit range through the command',
    () => {
      const hash =
        execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
          encoding: 'utf8',
        })
          .trim()
          .split('\n')[0] ?? '';
      const subject = execFileSync('git', ['show', '-s', '--format=%s', hash], {
        encoding: 'utf8',
      }).trim();
      const escaped = subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const result = spawnSync(
        process.execPath,
        ['scripts/leak-check.ts', '--range', hash],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            LEAK_DENYLIST: `^${escaped}$`,
            LEAK_DENYLIST_FILE: undefined,
          },
        },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`commit ${hash}:1: private-denylist #1`);
      expect(result.stdout).not.toContain(subject);
    },
  );
});
