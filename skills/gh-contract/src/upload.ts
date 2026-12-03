// Evidence images become GitHub attachments through the gh-attachment skill, installed next to this one.

import { stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { IMAGE_TYPES } from "./model.ts";
import { EnvError, run } from "./proc.ts";
import { type Repo, repoKey } from "./ref.ts";
import type { Attachment } from "./evidence/record.ts";

/** `<skills>/gh-contract/src` → `<skills>/gh-attachment/bin/gh-attachment`, both in the source repo and when installed. */
const UPLOADER = join(import.meta.dir, "..", "..", "gh-attachment", "bin", "gh-attachment");

export async function uploadAttachment(repo: Repo, file: string): Promise<Attachment> {
  const contentType = IMAGE_TYPES[extname(file).toLowerCase()];
  if (contentType === undefined) throw new EnvError(`${file} 不是支持的图片类型`);
  if (!(await Bun.file(file).exists())) throw new EnvError(`截图文件不存在：${file}`);
  if (!(await Bun.file(UPLOADER).exists())) throw new EnvError(`缺少 gh-attachment skill（${UPLOADER}），先安装它`);
  const r = await run([UPLOADER, repoKey(repo), file]);
  if (r.code !== 0) {
    const detail = r.stderr.trim() || r.stdout.trim() || `(exit ${r.code}，无输出)`;
    throw new EnvError(`上传 ${file} 失败：${detail}`);
  }
  const url = r.stdout.trim();
  if (url === "") throw new EnvError(`上传 ${file} 失败：gh-attachment 返回空 URL`);
  return { source: file, url, contentType, bytes: (await stat(file)).size };
}
