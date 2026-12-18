/** Detects private identifiers in repository content and optional commit messages. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Scan one labelled text, reporting rule names without exposing matched content. */
export function scan(
  content: string,
  label: string,
  denylist: RegExp[],
): string[] {
  const findings: string[] = [];
  const rules: [string, RegExp][] = [
    [
      'private-ipv4',
      /\b(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2})\b/gi,
    ],
    ['private-ipv6', /\b(?:fc|fd)[0-9a-f]{0,2}:(?:[0-9a-f:]*:[0-9a-f:]*)/gi],
    ['email', /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi],
    [
      'home-path',
      /(?:\/Users\/[^/\s]+\/|\/home\/[^/\s]+\/|[A-Z]:\\Users\\[^\\\s]+\\)/gi,
    ],
    ['fingerprint', /(?<![a-f0-9])[a-f0-9]{64}(?![a-f0-9])/gi],
  ];
  content.split(/\r?\n/).forEach((line, index) => {
    for (const [name, pattern] of rules) {
      if (line.includes(`leak-check: allow ${name}`)) continue;
      const matches = [...line.matchAll(pattern)];
      if (
        matches.some(
          ([match]) =>
            name !== 'email' ||
            !/^(?:noreply@|[^@]+@users\.noreply\.github\.com$|[^@]+@example\.(?:com|org|net)$)/i.test(
              match,
            ),
        )
      )
        findings.push(`${label}:${String(index + 1)}: ${name}`);
    }
    denylist.forEach((pattern, i) => {
      if (pattern.test(line))
        findings.push(
          `${label}:${String(index + 1)}: private-denylist #${String(i + 1)}`,
        );
    });
  });
  return findings;
}

/** Load private patterns without printing their contents on errors. */
export function loadDenylist(env: NodeJS.ProcessEnv): RegExp[] {
  const file =
    env.LEAK_DENYLIST_FILE ??
    join(homedir(), '.config', 'usage-accounting', 'leak-denylist');
  const entries = [
    env.LEAK_DENYLIST ?? '',
    existsSync(file) ? readFileSync(file, 'utf8') : '',
  ]
    .join('\n')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s !== '' && !s.startsWith('#'));
  try {
    return entries.map((entry) => new RegExp(entry, 'i'));
  } catch {
    throw new Error('Invalid private denylist expression');
  }
}

/** Inspect tracked and newly created files, plus a requested commit range. */
function main(): void {
  const denylist = loadDenylist(process.env);
  if (denylist.length === 0) {
    console.warn('Warning: no private denylist configured');
    if (process.env.CI === 'true' && process.env.LEAK_DENYLIST_OPTIONAL !== '1')
      process.exitCode = 1;
  }
  const files = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean);
  const findings: string[] = [];
  for (const file of new Set(files)) {
    if (!existsSync(file)) continue;
    const data = readFileSync(file);
    if (!data.includes(0))
      findings.push(...scan(data.toString('utf8'), file, denylist));
  }
  const index = process.argv.indexOf('--commits');
  if (index >= 0) {
    const range = process.argv[index + 1];
    if (!range) throw new Error('A commit range is required');
    const commits = execFileSync(
      'git',
      ['log', '--format=%H%x00%B%x00', range],
      { encoding: 'utf8' },
    ).split('\0');
    for (let i = 0; i + 1 < commits.length; i += 2)
      findings.push(
        ...scan(
          commits[i + 1] ?? '',
          `commit ${(commits[i] ?? '').trim()}`,
          denylist,
        ),
      );
  }
  findings.forEach((finding) => {
    console.log(finding);
  });
  if (findings.length) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
