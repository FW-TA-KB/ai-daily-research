import { spawnSync } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { root } from './collect.mjs';
import { reportValidation, runValidation } from './validate.mjs';

const allowedFiles = new Set(['index.html', '.nojekyll', 'robots.txt', '.gitignore', 'README.md', 'GUIDE.md', 'sources.json']);
const internal = /(?:^|\/)(?:AGENTS\.md|STATUS\.md|TODO\.md|_cache)(?:\/|$)/i;
const allowed = file => !internal.test(file) && (allowedFiles.has(file) || /^(?:scripts|data)\/.+/.test(file));
const splitPaths = text => text.split('\0').filter(Boolean);

// 외부 GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE 등을 상속하면 다른 저장소를 건드릴 수 있다.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|CONFIG_PARAMETERS|CONFIG_COUNT)$/i.test(key)));

function git(args, { input, mayFail = false } = {}) {
  const result = spawnSync('git', ['--literal-pathspecs', ...args], {
    cwd: root, env, encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !mayFail) throw new Error(`git ${args[0]} 실패 (${result.status}): ${result.stderr.trim() || result.stdout.trim()}`);
  return result;
}

function checkIndex() {
  const tracked = splitPaths(git(['ls-files', '--cached', '-z']).stdout);
  const staged = splitPaths(git(['diff', '--cached', '--name-only', '--no-renames', '-z']).stdout);
  const forbidden = [...new Set([...tracked.filter(file => internal.test(file)), ...staged.filter(file => !allowed(file))])];
  if (forbidden.length) throw new Error(`내부 추적 파일 또는 허용되지 않는 스테이징 경로: ${forbidden.join(', ')}`);
}

async function assertRegular(file) {
  let current = root;
  const parts = file.split('/');
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const stat = await lstat(current).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return; // 삭제를 스테이징할 수 있다.
    if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`일반 파일/디렉터리가 아닌 배포 경로: ${file}`);
    }
  }
}

async function main(args) {
  let dryRun = false;
  let message;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run' && !dryRun) dryRun = true;
    else if (args[i] === '--message' && message === undefined && args[i + 1]?.trim() && !args[i + 1].startsWith('--')) message = args[++i];
    else throw new Error('사용법: node scripts/publish.mjs [--dry-run] [--message "..."]');
  }

  const top = git(['rev-parse', '--show-toplevel'], { mayFail: true });
  if (top.status !== 0 || path.relative(await realpath(root), await realpath(top.stdout.trim())) !== '') {
    throw new Error('일일 리서치 폴더 자체가 Git 저장소 루트여야 합니다. 상위 저장소에는 배포하지 않습니다.');
  }
  checkIndex();
  const branch = git(['symbolic-ref', '--quiet', 'HEAD']).stdout.trim();
  const hasOrigin = git(['remote']).stdout.split(/\r?\n/).includes('origin');
  const files = () => [...new Set(splitPaths(git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).stdout))].filter(allowed);
  for (const file of [...files(), 'data/index.json']) await assertRegular(file);
  const validation = await runValidation({ fix: true, write: !dryRun });
  reportValidation(validation, { dryRun });
  if (validation.errors.length) throw new Error('검증 실패: 배포하지 않았습니다.');
  if (dryRun) {
    console.log(git(['status', '--short', '--untracked-files=normal']).stdout.trimEnd() || '작업 트리에 변경사항 없음');
    console.log(`드라이런 · 푸시 대상 ${hasOrigin ? `origin ${branch}` : '없음'} · 데이터/인덱스 쓰기, 스테이징, 커밋, 푸시 생략`);
    return;
  }
  checkIndex();
  const candidates = files();
  for (const file of candidates) await assertRegular(file);
  if (candidates.length) git(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: candidates.join('\0') + '\0' });
  checkIndex();
  const diff = git(['diff', '--cached', '--quiet'], { mayFail: true });
  if (diff.status === 0) { console.log('커밋할 변경사항 없음 · 푸시 생략'); return; }
  if (diff.status !== 1) throw new Error(`스테이징 확인 실패: ${diff.stderr.trim()}`);
  console.log(git(['commit', '-m', message ?? 'Update daily AI research archive']).stdout.trimEnd());
  if (hasOrigin) {
    const push = git(['push', '--no-follow-tags', 'origin', `HEAD:${branch}`]);
    console.log([push.stdout, push.stderr].map(text => text.trim()).filter(Boolean).join('\n'));
  } else console.log('origin 없음 · 로컬 커밋만 생성');
}

await main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
