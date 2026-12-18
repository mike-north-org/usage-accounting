/** Exercise stored object and message scanning in isolated Git histories. */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe.skipIf(Number(process.versions.node.split('.')[0]) < 24)(
  'history scanning',
  () => {
    it('scans divergent base and head objects in one bare store', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fork-scan-'));
      const repo = join(dir, 'source');
      const store = join(dir, 'objects.git');
      const secret = ['synthetic', 'fork', 'needle'].join('-');
      const env = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Writer',
        GIT_AUTHOR_EMAIL: 'writer@example.com',
        GIT_COMMITTER_NAME: 'Writer',
        GIT_COMMITTER_EMAIL: 'writer@example.com',
      };
      const git = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: repo,
          env,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      try {
        execFileSync('git', ['init', '-q', repo]);
        git('commit', '--allow-empty', '-q', '-m', 'root');
        git('checkout', '-qb', 'fork');
        git('commit', '--allow-empty', '-q', '-m', secret);
        const head = git('rev-parse', 'HEAD');
        git('checkout', '-q', '-');
        git('commit', '--allow-empty', '-q', '-m', 'base');
        const base = git('rev-parse', 'HEAD');
        execFileSync('git', ['init', '--bare', '-q', store]);
        execFileSync('git', [
          '--git-dir',
          store,
          'fetch',
          '-q',
          repo,
          base,
          head,
        ]);
        const result = spawnSync(
          process.execPath,
          [
            resolve('scripts/leak-check.ts'),
            '--git-dir',
            store,
            '--range',
            `${base}..${head}`,
          ],
          {
            encoding: 'utf8',
            env: {
              ...env,
              LEAK_DENYLIST: secret,
              LEAK_DENYLIST_FILE: undefined,
            },
          },
        );
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('private-denylist #1');
        expect(result.stdout).not.toContain(secret);
        expect(result.stderr).not.toContain(secret);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    it('exempts trailer addresses in reachable headers only', () => {
      const repo = mkdtempSync(join(tmpdir(), 'trailer-test-'));
      const author = ['writer', 'synthetic.test'].join('@');
      const committer = ['integrator', 'synthetic.test'].join('@');
      const other = ['other', 'synthetic.test'].join('@');
      const env = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Writer',
        GIT_AUTHOR_EMAIL: author,
        GIT_COMMITTER_NAME: 'Integrator',
        GIT_COMMITTER_EMAIL: committer,
      };
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
      try {
        git('init', '-q');
        git('commit', '--allow-empty', '-q', '-m', 'base');
        const base = git('rev-parse', 'HEAD');
        git(
          'commit',
          '--allow-empty',
          '-q',
          '--author',
          `Another <${committer}>`,
          '-m',
          `change\n\nCo-authored-by: Writer <${author.toUpperCase()}>\nCo-authored-by: Integrator <${committer}>`,
        );
        const good = git('rev-parse', 'HEAD');
        const check = (range: string) =>
          spawnSync(
            process.execPath,
            [
              resolve('scripts/leak-check.ts'),
              '--root',
              repo,
              '--range',
              range,
            ],
            {
              encoding: 'utf8',
              env: {
                ...env,
                LEAK_DENYLIST: 'unrelated-synthetic-pattern',
                LEAK_DENYLIST_FILE: undefined,
              },
            },
          );
        expect(check(`${base}..${good}`).status).toBe(0);
        git(
          'commit',
          '--allow-empty',
          '-q',
          '--author',
          `Other <${other}>`,
          '-m',
          `change\n\nCo-authored-by: Other <${other}>`,
        );
        expect(check(`${good}..HEAD`).stdout).toContain('email');
        git('reset', '--hard', '-q', good);
        git(
          'commit',
          '--allow-empty',
          '-q',
          '-m',
          `change\n\nCo-authored-by: Writer <${author}>\n\nordinary body`,
        );
        expect(check(`${good}..HEAD`).stdout).toContain('email');
        git('reset', '--hard', '-q', good);
        git(
          'commit',
          '--allow-empty',
          '-q',
          '-m',
          `change\n\nCo-authored-by: Other <${other}>`,
        );
        const bad = check(`${good}..HEAD`);
        expect(bad.status).toBe(1);
        expect(bad.stdout).toContain('email');
        expect(bad.stdout).not.toContain(other);
        git('commit', '--allow-empty', '-q', '-m', `message ${author}`);
        expect(check('HEAD^..HEAD').stdout).toContain('email');
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
    it('finds removed blobs, unsafe paths, symlink targets, messages and merge resolutions', () => {
      const dir = mkdtempSync(join(tmpdir(), 'history-test-'));
      const repo = join(dir, 'repo');
      const secret = ['synthetic', 'private', 'token'].join('-');
      const scanner = resolve('scripts/leak-check.ts');
      const git = (...args: string[]): string =>
        execFileSync('git', args, {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
          },
        }).trim();
      try {
        execFileSync('git', ['init', '-q', repo]);
        const deny = join(dir, 'denylist');
        writeFileSync(deny, secret);
        const commit = (message: string): string => {
          git('add', '-A');
          git('commit', '-q', '-m', message);
          return git('rev-parse', 'HEAD');
        };
        const check = (base: string, head: string) =>
          spawnSync(
            process.execPath,
            [scanner, '--root', repo, '--range', `${base}..${head}`],
            {
              encoding: 'utf8',
              env: {
                ...process.env,
                LEAK_DENYLIST: '',
                LEAK_DENYLIST_FILE: deny,
              },
            },
          );
        writeFileSync(join(repo, 'file'), 'initial');
        const base = commit('initial');
        writeFileSync(join(repo, 'file'), secret);
        commit('add');
        writeFileSync(join(repo, 'file'), 'clean');
        let head = commit('remove');
        expect(check(base, head).stdout).toContain('private-denylist #1');
        const pathBase = head;
        writeFileSync(join(repo, secret), 'clean');
        head = commit('path');
        const pathResult = check(pathBase, head);
        expect(pathResult.status).toBe(1);
        expect(pathResult.stdout).toContain('path #');
        expect(pathResult.stdout).not.toContain(secret);
        const linkBase = head;
        rmSync(join(repo, secret));
        symlinkSync(
          ['/Users', 'Synthetic Name', 'file'].join('/'),
          join(repo, 'link'),
        );
        head = commit('link');
        expect(check(linkBase, head).stdout).toContain('home-path');
        const messageBase = head;
        rmSync(join(repo, 'link'));
        head = commit(secret);
        const messageResult = check(messageBase, head);
        expect(messageResult.stdout).toContain('private-denylist #1');
        expect(messageResult.stdout).not.toContain(secret);
        const cleanBase = commitWithFile();
        function commitWithFile(): string {
          writeFileSync(join(repo, 'file'), 'base');
          return commit('clean base');
        }
        git('checkout', '-qb', 'side');
        writeFileSync(join(repo, 'file'), 'side');
        commit('side');
        git('checkout', '-q', '-');
        writeFileSync(join(repo, 'file'), 'main');
        commit('main');
        spawnSync('git', ['merge', '--no-commit', 'side'], {
          cwd: repo,
          encoding: 'utf8',
        });
        writeFileSync(join(repo, 'file'), secret);
        commit('merge resolution');
        writeFileSync(join(repo, 'file'), 'clean');
        head = commit('remove resolution');
        expect(check(cleanBase, head).stdout).toContain('private-denylist #1');
        writeFileSync(join(repo, 'file'), 'cleaner');
        const cleanHead = commit('clean');
        expect(check(head, cleanHead).status).toBe(0);
        rmSync(join(repo, 'file'));
        symlinkSync(secret, join(repo, 'file'));
        commit('type change');
        rmSync(join(repo, 'file'));
        const removed = commit('remove link');
        expect(check(cleanHead, removed).stdout).toContain(
          'private-denylist #1',
        );
        writeFileSync(join(repo, 'source'), 'clean');
        const renameBase = commit('source');
        git('mv', 'source', secret);
        commit('rename');
        rmSync(join(repo, secret));
        const renameEnd = commit('remove renamed');
        const renamed = check(renameBase, renameEnd);
        expect(renamed.stdout).toContain('private-denylist #1');
        expect(renamed.stdout).not.toContain(secret);
        writeFileSync(join(repo, 'unstaged'), secret);
        const local = spawnSync(process.execPath, [scanner, '--root', repo], {
          encoding: 'utf8',
          env: { ...process.env, LEAK_DENYLIST: '', LEAK_DENYLIST_FILE: deny },
        });
        expect(local.stdout).toContain('private-denylist #1');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
