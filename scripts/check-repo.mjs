// 仓库约定检查：换行符、配置项文档、流程图格式和 Gmail 账号变量名。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  encoding: "utf8"
}).split("\0").filter(Boolean);
const read = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};
const failures = [];

for (const path of files) {
  const text = read(path);
  if (text && !text.includes("\0") && text.includes("\r")) {
    failures.push(`${path}：含 CR 换行符，只能使用 LF`);
  }
}

const envBody = read("src/types.ts").match(/export interface Env \{([\s\S]*?)\n\}/)[1];
const envKeys = [...envBody.matchAll(/^\s*([A-Z][A-Z0-9_]*)\??:/gm)].map((match) => match[1]);
const templates = `${read("cloudflare.config.example.ts")}\n${read(".dev.vars.example")}`;
const docs = files.filter((path) => path.endsWith(".md")).map(read).join("\n");
for (const key of envKeys) {
  const pattern = new RegExp(`\\b${key}\\b`);
  if (!pattern.test(templates)) failures.push(`src/types.ts：${key} 未出现在 cloudflare.config.example.ts 或 .dev.vars.example`);
  if (!pattern.test(docs)) failures.push(`src/types.ts：${key} 未写入任何 Markdown 文档`);
}

for (const path of files.filter((file) => file.endsWith(".md"))) {
  for (const [, lang, body] of (read(path) ?? "").matchAll(/^```([^\n]*)\n([\s\S]*?)^```/gm)) {
    if (lang.trim() !== "mermaid" && /[─│┌┐└┘├┤┬┴┼▼▲►◄→↓←↑]|-->|==>/.test(body)) {
      failures.push(`${path}：流程图或状态图须使用 mermaid 代码块`);
    }
  }
}

const accountVarFiles = new Set(["src/services/config.ts", "src/types.ts"]);
for (const path of files.filter((file) => file.startsWith("src/") && !accountVarFiles.has(file))) {
  if (/GMAIL_(?:REFRESH_TOKEN|DIRECT_LABEL)_(?:\$\{|["'`])/.test(read(path) ?? "")) {
    failures.push(`${path}：带编号的 Gmail 账号变量名须通过 gmailAccountVar() 生成`);
  }
}

for (const failure of failures) console.error(failure);
if (failures.length > 0) process.exitCode = 1;
else console.log("仓库约定检查通过。");
