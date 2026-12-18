/** Detects private identifiers in repository content and optional commit messages. */
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  existsSync,
  readFileSync,
  lstatSync,
  readlinkSync,
  readdirSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Exceptions are exact reviewed values at a single repository path. */
type Exception = { path: string; rule: string; value: string };

/** Scan one labelled text, reporting rule names without exposing matched content. */
export function scan(
  content: string,
  label: string,
  denylist: RegExp[],
  exceptions: Exception[] = [],
  commitEmails: ReadonlySet<string> = new Set(),
  trailerStart = Number.POSITIVE_INFINITY,
  parsedTrailers: ReadonlySet<string> = new Set(),
): string[] {
  const findings: string[] = [];
  const rules: [string, RegExp][] = [
    ['private-ipv4', /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)/g],
    ['private-ipv6', /(?<![\da-f:])f[cd][0-9a-f]{2}:[0-9a-f:]+(?![\da-f:])/gi],
    [
      'email',
      /(?<![A-Z0-9._%+/@-])(?:[A-Z0-9._%+-]+|"[^"\r\n]+")@[A-Z0-9][A-Z0-9-]*(?:\.[A-Z0-9-]+)*(?![A-Z0-9\\-]|\.[A-Z0-9])/gi,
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
    // Only a co-author trailer may repeat an identity already in reachable history.
    const trailerAddress =
      /^Co-authored-by:\s+[^<>\r\n]*<([^<>\s]+)>\s*$/i.exec(line)?.[1];
    for (const [name, pattern] of rules) {
      const matches = [...line.matchAll(pattern)];
      if (
        matches.some((result) => {
          const match = result[0];
          if (
            name === 'email' &&
            index >= trailerStart &&
            parsedTrailers.has(line.trim()) &&
            trailerAddress === match &&
            result.index === line.lastIndexOf('<') + 1 &&
            commitEmails.has(match.toLowerCase())
          )
            return false;
          if (
            exceptions.some(
              (entry) =>
                entry.path === label &&
                entry.rule === name &&
                entry.value === match,
            )
          )
            return false;
          // The workspace protocol is package syntax, not a mailbox domain.
          const workspace =
            match.endsWith('@workspace') &&
            line.slice(result.index + match.length).startsWith(':');
          const numericVersion = /^\d+(?:\.\d+)*$/.test(
            match.split('@')[1] ?? '',
          );
          return name === 'private-ipv6'
            ? isIP(match) === 6
            : name === 'private-ipv4'
              ? (() => {
                  const n = match.split('.').map(Number);
                  return (
                    n.every((x) => x <= 255) &&
                    (n[0] === 10 ||
                      (n[0] === 172 &&
                        (n[1] ?? 0) >= 16 &&
                        (n[1] ?? 0) <= 31) ||
                      (n[0] === 192 && n[1] === 168))
                  );
                })()
              : name !== 'email' ||
                (!workspace &&
                  !numericVersion &&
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
  if (
    env.LEAK_DENYLIST_FILE !== undefined &&
    !existsSync(env.LEAK_DENYLIST_FILE)
  )
    throw new Error('Private denylist file is unavailable');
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
function git(root: string, args: string[], input?: Buffer): Buffer {
  try {
    return execFileSync('git', args, {
      cwd: root,
      input,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    throw new Error('Unable to read repository objects');
  }
}

/** Collect public commit identities without buffering or logging Git output. */
async function reachableEmails(
  root: string,
  head: string,
): Promise<Set<string>> {
  const child = spawn('git', ['log', '--format=%ae%n%ce', head], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const completed = new Promise<void>((resolve, reject) => {
    child.on('error', () => {
      reject(new Error('Unable to read repository identities'));
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('Unable to read repository identities'));
    });
  });
  const emails = new Set<string>();
  for await (const line of createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  })) {
    if (line) emails.add(line.toLowerCase());
  }
  await completed;
  return emails;
}

/** Inspect the index or committed trees and all changed blobs in a range. */
async function main(): Promise<void> {
  const denylist = loadDenylist(process.env);
  const exceptions = JSON.parse(
    readFileSync(new URL('./leak-check-allow.json', import.meta.url), 'utf8'),
  ) as Exception[];
  if (denylist.length === 0) {
    console.warn('Warning: no private denylist configured');
    if (process.env.CI === 'true' && process.env.LEAK_DENYLIST_OPTIONAL !== '1')
      process.exitCode = 1;
  }
  const findings: string[] = [];
  const rootIndex = process.argv.indexOf('--root');
  const root = rootIndex >= 0 ? (process.argv[rootIndex + 1] ?? '.') : '.';
  const gitDirIndex = process.argv.indexOf('--git-dir');
  if (gitDirIndex >= 0) {
    const gitDir = process.argv[gitDirIndex + 1];
    if (!gitDir) throw new Error('A Git directory is required');
    process.env.GIT_DIR = resolve(gitDir);
  }
  const index = process.argv.indexOf('--range');
  const range = index >= 0 ? process.argv[index + 1] : undefined;
  const filesIndex = process.argv.indexOf('--files');
  const filesRoot = filesIndex >= 0 ? process.argv[filesIndex + 1] : undefined;
  if (filesIndex >= 0 && !filesRoot) throw new Error('A directory is required');
  if (index >= 0 && !range) throw new Error('A commit range is required');
  let number = 0;
  const inspect = (path: string, data: Buffer): void => {
    const pathFindings = scan(path, 'path', denylist);
    const label = pathFindings.length
      ? `path #${String(++number)}`
      : Array.from(path, (c) => {
          const code = c.charCodeAt(0);
          return code < 32 || (code >= 127 && code <= 159)
            ? `\\u${code.toString(16).padStart(4, '0')}`
            : c;
        }).join('');
    findings.push(...scan(path, label, denylist));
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
    findings.push(
      ...scan(content, path, denylist, exceptions).map(
        (finding) => label + finding.slice(path.length),
      ),
    );
  };
  if (filesRoot) {
    const walk = (directory: string, relative: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        const full = join(directory, entry.name);
        if (entry.isDirectory()) walk(full, path);
        else if (entry.isSymbolicLink())
          inspect(path, Buffer.from(readlinkSync(full)));
        else if (entry.isFile()) inspect(path, readFileSync(full));
        else throw new Error('Unsupported file in scanned directory');
      }
    };
    walk(filesRoot, '');
    findings.forEach((finding) => {
      console.log(finding);
    });
    if (findings.length) process.exitCode = 1;
    return;
  }
  const rangeHead = range
    ? range.includes('..')
      ? range.slice(range.lastIndexOf('..') + 2) || 'HEAD'
      : range
    : '';
  const tree = range
    ? git(root, ['rev-parse', '--verify', `${rangeHead}^{commit}`])
        .toString()
        .trim()
    : git(root, ['write-tree']).toString().trim();
  const entries = git(root, ['ls-tree', '-rz', '--full-tree', tree])
    .toString('utf8')
    .split('\0');
  for (const entry of entries) {
    const match = /^\d+ blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (match?.[1] && match[2])
      inspect(match[2], git(root, ['cat-file', 'blob', match[1]]));
  }
  if (!range) {
    for (const path of git(root, [
      'ls-files',
      '-co',
      '--exclude-standard',
      '-z',
    ])
      .toString()
      .split('\0')
      .filter(Boolean)) {
      const full = join(root, path);
      if (!existsSync(full) && !lstatSafe(full)) continue;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) inspect(path, Buffer.from(readlinkSync(full)));
      else if (stat.isFile()) inspect(path, readFileSync(full));
    }
  }
  if (range) {
    const trustedIndex = process.argv.indexOf('--trusted-base');
    const trusted =
      trustedIndex >= 0
        ? process.argv[trustedIndex + 1]
        : range.includes('..')
          ? range.split('..')[0]
          : tree;
    if (!trusted) throw new Error('A trusted base is required');
    const commitEmails = await reachableEmails(root, trusted);
    const commits = git(root, ['rev-list', '--reverse', range])
      .toString()
      .trim()
      .split('\n')
      .filter(Boolean);
    for (const commit of commits) {
      const message = git(root, ['show', '-s', '--format=%B', commit]);
      const lines = message.toString().trimEnd().split(/\r?\n/);
      let trailerStart = lines.length - 1;
      while (trailerStart > 0 && lines[trailerStart - 1]?.trim())
        trailerStart--;
      const parsedTrailers = new Set(
        git(root, ['interpret-trailers', '--parse'], message)
          .toString()
          .trimEnd()
          .split('\n')
          .map((line) => line.trim()),
      );
      findings.push(
        ...scan(
          message.toString(),
          `commit ${commit}`,
          denylist,
          [],
          commitEmails,
          trailerStart,
          parsedTrailers,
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
        commit,
      ])
        .toString()
        .split('\0');
      for (let i = 0; i + 1 < records.length; i += 2) {
        const match = /^:\d+ (\d+) [a-f0-9]+ ([a-f0-9]+) ([AMTCR])\d*$/.exec(
          records[i] ?? '',
        );
        const path =
          records[i + 1 + (match?.[3] === 'C' || match?.[3] === 'R' ? 1 : 0)];
        if (match?.[3] === 'C' || match?.[3] === 'R') i++;
        if (match?.[2] && match[1] !== '160000' && path)
          inspect(path, git(root, ['cat-file', 'blob', match[2]]));
      }
    }
  }
  findings.forEach((finding) => {
    console.log(finding);
  });
  if (findings.length) process.exitCode = 1;
}
/** Broken symlinks remain scannable as stored targets. */
function lstatSafe(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
