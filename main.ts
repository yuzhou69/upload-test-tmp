// Token Radar 的入口（Node 22 标准库 only，无构建、无安装）。
//
// 读密封快照（默认 /input/snapshot.json，或 --input <文件|目录>），用 lib/model.ts 的
// Comps-Calibrated 模型算出 178 行板子，写 /output/board.json 与 /output/data.js，
// 再把本仓库的 dashboard/ 与 screenshots/ 拷进 /output，最后写 /output/dossier.json，
// 也就是裁判读的那份摘要（vendored make.fun 库生成）。
//
// 仪表盘是静态页，不走网络：dashboard/index.html、app.css、app.js 读 /output/data.js。
// 本地跑：
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertUniqueSlugs, boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** 裁判的上限（reference/gate.json）：文本上限参与成文，其余只作拒绝。 */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <值>，没有就取 fallback；也认 --name=值 的写法。 */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: ${inputFile} 没有快照：传 --input <snapshot.json|目录>，或挂载密封的 /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
assertUniqueSlugs(snapshot);
const { board, radar, comps } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: 模型写出的板子过不了关：${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

// 写盘后复核：从磁盘读回 board.json 再验一次行数、严格递减与农场步骤，
// 内存里的板子过了关不等于落盘的也过了关；落盘不对就 loud fail，不再往下走。
const written = JSON.parse(readFileSync(join(out, 'board.json'), 'utf8')) as { rows: { rank: number; slug: string; implied_value_usd: number; farm_steps: string[] }[] };
const writtenIssue = ((): string | null => {
  if (!Array.isArray(written.rows) || written.rows.length !== board.length) return `落盘的 board.json 有 ${Array.isArray(written.rows) ? written.rows.length : '?' } 行，内存里是 ${board.length} 行`;
  for (let i = 0; i < written.rows.length; i++) {
    const row = written.rows[i]!;
    if (row.rank !== i + 1) return `落盘的 board.json 第 ${i + 1} 行 rank 是 ${row.rank}`;
    if (i > 0 && row.implied_value_usd >= written.rows[i - 1]!.implied_value_usd) return `落盘的 board.json 第 ${i + 1} 行隐含估值不严格递减`;
    if (!Array.isArray(row.farm_steps) || row.farm_steps.length !== 6) return `落盘的 board.json 里 ${row.slug} 有 ${Array.isArray(row.farm_steps) ? row.farm_steps.length : '?'} 条农场步骤`;
  }
  return null;
})();
if (writtenIssue !== null) {
  process.stderr.write(`token radar: 写盘复核失败：${writtenIssue}\n`);
  process.exit(1);
}

/** 把一个目录下的普通文件拷进 `to`，跳过点开头的名字，返回拷好的文件名。 */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ 只有 ${shots.length} 张图：要交 3 张，板子、详情、筛选各一\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}：文件名只能是字母、数字与 . _ -，1 到 128 字符\n`);
    process.exit(1);
  }
}

// dossier 最后写：裁判用同一份 vendored 库从这份 /output 重算并逐字节比对。
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

const top5 = board.slice(0, 5).map((r) => `${r.rank}. ${r.slug} $${r.implied_value_usd.toLocaleString('en-US')}`);
process.stdout.write(
  `token radar: ${snapshot.protocols.length} 个协议，watchlist ${snapshot.watchlist.length} 个，板子 ${board.length} 行（early ${radar.early_size}，live ${radar.live_size} 个另放）\n` +
    `token radar: 可比倍数池 ${comps.pool_size} 个已发币协议，全局兜底倍数 ${comps.fallback_multiple}\n` +
    `token radar: 前 5 名：${top5.join('；')}\n` +
    `token radar: 已写 ${join(out, 'board.json')}、${join(out, 'data.js')}、${join(out, 'dashboard')}、${join(out, 'screenshots')}（${shots.length} 张图）与 ${join(out, 'dossier.json')}\n`,
);
