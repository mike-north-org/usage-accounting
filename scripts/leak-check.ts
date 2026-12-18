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
  allowMarkers = true,
): string[] {
  const findings: string[] = [];
  const rules: [string, RegExp][] = [
    ['private-ipv4', /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g],
    ['private-ipv6', /(?<![\da-f:])f[cd][0-9a-f]{2}:[0-9a-f:]+(?![\da-f:])/gi],
    [
      'email',
      /(?<![A-Z0-9._%+/@-])[A-Z0-9._%+-]+@[A-Z][A-Z0-9-]*(?:\.[A-Z0-9-]+)*(?![A-Z0-9.\\-])/gi,
    ],
    [
      'home-path',
      /(?:["']\/(?:Users|home)\/[^/"'\r\n]+|\/Users\/[^/\s"']+|\/home\/[^/\s"']+|[A-Z]:\\{1,2}Users\\{1,2}[^\\\s"']+)/gi,
    ],
    [
      'fingerprint',
      /(?<![a-f0-9])[a-f0-9]{64}(?![a-f0-9])|SHA256:[A-Za-z0-9+/]{43}(?![A-Za-z0-9+/])/gi,
    ],
  ];
  content.split(/\r?\n/).forEach((line, index) => {
    for (const [name, pattern] of rules) {
      if (
        allowMarkers &&
        new RegExp(`leak-check: allow ${name}(?:\\s|$)`).test(line)
      )
        continue;
      const matches = [...line.matchAll(pattern)];
      if (
        matches.some((result) => {
          const match = result[0];
          // The workspace protocol is package syntax, not a mailbox domain.
          const workspace =
            match.endsWith('@workspace') &&
            line.slice(result.index + match.length).startsWith(':');
          return name === 'private-ipv4'
            ? (() => {
                const n = match.split('.').map(Number);
                return (
                  n.every((x) => x <= 255) &&
                  (n[0] === 10 ||
                    (n[0] === 172 && (n[1] ?? 0) >= 16 && (n[1] ?? 0) <= 31) ||
                    (n[0] === 192 && n[1] === 168))
                );
              })()
            : name !== 'email' ||
                (!workspace &&
                  !/^(?:noreply@(?:github\.com|anthropic\.com)|[^@]+@users\.noreply\.github\.com|[^@]+@(?:[a-z0-9-]+\.)*example\.(?:com|org|net))$/i.test(
                    match,
                  ));
        })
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

/** Read repository objects without ever surfacing Git's potentially private output. */
function git(root: string, args: string[]): Buffer {
  try {
    return execFileSync('git', args, {
      cwd: root,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new Error('Unable to read repository objects');
  }
}

/** Inspect the index or committed trees and all changed blobs in a range. */
function main(): void {
  const denylist = loadDenylist(process.env);
  if (denylist.length === 0) {
    console.warn('Warning: no private denylist configured');
    if (process.env.CI === 'true' && process.env.LEAK_DENYLIST_OPTIONAL !== '1')
      process.exitCode = 1;
  }
  const findings: string[] = [];
  const rootIndex = process.argv.indexOf('--root');
  const root = rootIndex >= 0 ? (process.argv[rootIndex + 1] ?? '.') : '.';
  const index = process.argv.indexOf('--range');
  const range = index >= 0 ? process.argv[index + 1] : undefined;
  if (index >= 0 && !range) throw new Error('A commit range is required');
  let number = 0;
  const inspect = (path: string, hash: string): void => {
    const pathFindings = scan(path, 'path', denylist, false);
    const label = pathFindings.length ? `path #${String(++number)}` : path;
    findings.push(...scan(path, label, denylist, false));
    const data = git(root, ['cat-file', 'blob', hash]);
    let content: string;
    if (data[0] === 0xff && data[1] === 0xfe)
      content = data.subarray(2).toString('utf16le');
    else if (data[0] === 0xfe && data[1] === 0xff) {
      const copy = Buffer.from(data.subarray(2));
      if (copy.length % 2) {
        findings.push(`${label}: binary-file`);
        return;
      }
      content = copy.swap16().toString('utf16le');
    } else if (data.includes(0)) {
      findings.push(`${label}: binary-file`);
      return;
    } else content = data.toString('utf8');
    findings.push(...scan(content, label, denylist));
  };
  const tree = range ? 'HEAD' : git(root, ['write-tree']).toString().trim();
  const entries = git(root, ['ls-tree', '-rz', '--full-tree', tree])
    .toString('utf8')
    .split('\0');
  for (const entry of entries) {
    const match = /^\d+ blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (match?.[1] && match[2]) inspect(match[2], match[1]);
  }
  if (range) {
    const commits = git(root, ['rev-list', '--reverse', range])
      .toString()
      .trim()
      .split('\n')
      .filter(Boolean);
    for (const commit of commits) {
      findings.push(
        ...scan(
          git(root, ['show', '-s', '--format=%B', commit]).toString(),
          `commit ${commit}`,
          denylist,
          false,
        ),
      );
      const records = git(root, [
        'diff-tree',
        '--root',
        '-m',
        '-r',
        '--no-commit-id',
        '--raw',
        '-z',
        '--no-renames',
        commit,
      ])
        .toString()
        .split('\0');
      for (let i = 0; i + 1 < records.length; i += 2) {
        const match = /^:\d+ \d+ [a-f0-9]+ ([a-f0-9]+) ([AM])$/.exec(
          records[i] ?? '',
        );
        const path = records[i + 1];
        if (match?.[1] && path) inspect(path, match[1]);
      }
    }
  }
  findings.forEach((finding) => {
    console.log(finding);
  });
  if (findings.length) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
