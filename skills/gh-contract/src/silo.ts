import { homedir } from "node:os";
import { join } from "node:path";
import { EnvError } from "./proc.ts";

const KEYCLOAK_TOKEN = "https://keycloak.237575.xyz/realms/moat/protocol/openid-connect/token";
const S3_ENDPOINT = "https://s3.237575.xyz";
const BUCKET = "gh-issue";
const ROLE_PREFIX = "arn:minio:iam:::role/";

export type SiloCredentials = { readonly clientId: string; readonly clientSecret: string };
export type StsCredentials = { readonly accessKeyId: string; readonly secretAccessKey: string; readonly sessionToken: string };

export const sceneKey = (sha256: string): string => `scenes/${sha256}.tar.gz`;
export const sceneUrl = (sha256: string): string => `${S3_ENDPOINT}/${BUCKET}/${sceneKey(sha256)}`;

export function roleArnFor(clientId: string): string {
  return ROLE_PREFIX + new Bun.CryptoHasher("sha1").update(clientId).digest("base64url");
}

export async function readCredentials(home: string = homedir()): Promise<SiloCredentials> {
  const dir = join(home, ".config", "silo-ririagent");
  const read = async (name: string): Promise<string> => {
    const file = Bun.file(join(dir, name));
    if (!(await file.exists())) throw new EnvError(`缺少 Silo 凭据文件 ${join(dir, name)}`, { nextSteps: [`在 ${dir} 下放置 client_id 和 client_secret（见 headless-auth skill）`] });
    const text = (await file.text()).trim();
    if (text === "") throw new EnvError(`Silo 凭据文件 ${join(dir, name)} 为空`);
    return text;
  };
  return { clientId: await read("client_id"), clientSecret: await read("client_secret") };
}

async function accessToken(c: SiloCredentials): Promise<string> {
  const res = await fetch(KEYCLOAK_TOKEN, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: c.clientId, client_secret: c.clientSecret }),
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EnvError(`Keycloak 令牌端点返回非 JSON（HTTP ${res.status}）`);
  }
  const o = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  if (res.ok && typeof o.access_token === "string") return o.access_token;
  const reason = typeof o.error_description === "string" ? o.error_description : typeof o.error === "string" ? o.error : `HTTP ${res.status}`;
  throw new EnvError(`Keycloak 拒绝 client_credentials：${reason}`);
}

const xmlTag = (xml: string, tag: string): string | null => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1] ?? null;

export function parseStsResponse(status: number, xml: string): StsCredentials {
  const accessKeyId = xmlTag(xml, "AccessKeyId");
  const secretAccessKey = xmlTag(xml, "SecretAccessKey");
  const sessionToken = xmlTag(xml, "SessionToken");
  if (status === 200 && accessKeyId !== null && secretAccessKey !== null && sessionToken !== null) {
    return { accessKeyId, secretAccessKey, sessionToken };
  }
  throw new EnvError(`Silo STS 拒绝 AssumeRoleWithWebIdentity：${xmlTag(xml, "Message") ?? `HTTP ${status}`}`);
}

async function assumeRole(clientId: string, token: string): Promise<StsCredentials> {
  const res = await fetch(`${S3_ENDPOINT}/`, {
    method: "POST",
    body: new URLSearchParams({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      DurationSeconds: "900",
      RoleArn: roleArnFor(clientId),
      WebIdentityToken: token,
    }),
  });
  return parseStsResponse(res.status, await res.text());
}

export type PublicCheck = { readonly kind: "ok" } | { readonly kind: "bad"; readonly reason: string };

export function judgePublicResponse(status: number, length: string | null, bytes: number): PublicCheck {
  if (status !== 200) return { kind: "bad", reason: `匿名 HEAD 返回 HTTP ${status}` };
  if (length !== String(bytes)) return { kind: "bad", reason: `匿名读取长度 ${length ?? "未知"} 与上传的 ${bytes} 字节不符` };
  return { kind: "ok" };
}

export async function uploadScene(tarPath: string, sha256: string): Promise<string> {
  const creds = await readCredentials();
  const token = await accessToken(creds);
  const sts = await assumeRole(creds.clientId, token);
  const s3 = new Bun.S3Client({
    endpoint: S3_ENDPOINT,
    region: "us-east-1",
    bucket: BUCKET,
    accessKeyId: sts.accessKeyId,
    secretAccessKey: sts.secretAccessKey,
    sessionToken: sts.sessionToken,
    virtualHostedStyle: false,
  });
  const file = Bun.file(tarPath);
  const bytes = file.size;
  try {
    await s3.write(sceneKey(sha256), file, { type: "application/gzip" });
  } catch (e) {
    throw new EnvError(`上传到 Silo 失败：${e instanceof Error ? e.message : String(e)}`);
  }
  const url = sceneUrl(sha256);
  const head = await fetch(url, { method: "HEAD" });
  const verdict = judgePublicResponse(head.status, head.headers.get("content-length"), bytes);
  if (verdict.kind === "bad") throw new EnvError(`现场包已上传但公开链接校验失败：${verdict.reason}（${url}）`);
  return url;
}
