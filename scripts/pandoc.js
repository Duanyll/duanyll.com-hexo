// markdown 渲染器：把正文原样交给 pandoc。
//
// 语法扩展全部在 pandoc 一侧（pandoc/defaults.yaml 和 pandoc/filters/），
// 这里只负责启动进程，并把 filter 需要的两样信息传过去：
//   source-path      文件相对 source/ 的路径，links.lua 用它解析相对链接
//   header-includes  front matter 里的 TeX 导言区，tikz.lua 用它渲染 TikZ 图

const { spawn, spawnSync } = require("child_process");
const os = require("os");
const path = require("path");

const baseArgs = [
  "-d",
  path.join(hexo.base_dir, "pandoc", "defaults.yaml"),
  "-t",
  "html5",
  "--math-method=mathjax",
];

// 渲染器只拿得到正文，front matter 要在这里先记下来
const headerIncludes = new Map();
hexo.extend.filter.register("before_post_render", (data) => {
  if (data.source && typeof data["header-includes"] === "string") {
    headerIncludes.set(path.join(hexo.source_dir, data.source), data["header-includes"]);
  }
  return data;
});

function pandocArgs(file) {
  const args = [...baseArgs];
  if (file) {
    const source = path.relative(hexo.source_dir, file).split(path.sep).join("/");
    args.push("-M", `source-path=${source}`);
    if (headerIncludes.has(file)) {
      args.push("-M", `header-includes=${headerIncludes.get(file)}`);
    }
  }
  return args;
}

function report(file, stderr) {
  const message = stderr.trim();
  if (message) hexo.log.warn(`pandoc: ${file || "（模板里的片段）"}\n${message}`);
}

// Hexo 会同时渲染所有文章，这里限制同时运行的 pandoc 进程数
const maxRunning = Math.max(2, os.availableParallelism());
let running = 0;
const waiting = [];

function runPandoc(text, file) {
  return new Promise((resolve, reject) => {
    const child = spawn("pandoc", pandocArgs(file), { cwd: hexo.base_dir });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => {
      reject(new Error(`无法运行 pandoc：${error.message}`));
    });
    child.on("close", (code) => {
      const message = Buffer.concat(stderr).toString();
      if (code !== 0) {
        reject(new Error(`pandoc 渲染 ${file} 失败（退出码 ${code}）\n${message}`));
      } else {
        report(file, message);
        resolve(Buffer.concat(stdout).toString());
      }
    });
    child.stdin.on("error", () => {}); // pandoc 提前退出时由 close 报错
    child.stdin.end(text);
  });
}

async function render(data) {
  // 满了就排队，等前面的把位置直接交过来
  if (running >= maxRunning) await new Promise((resolve) => waiting.push(resolve));
  else running++;
  try {
    return await runPandoc(data.text, data.path);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

// 主题模板里的 markdown() 是同步调用（页脚、许可协议这几句话），每个页面都会调一次，
// 所以按内容缓存，同一段文字只起一次进程。
const fragments = new Map();

function renderSync(data) {
  if (!fragments.has(data.text)) {
    const result = spawnSync("pandoc", pandocArgs(null), {
      cwd: hexo.base_dir,
      input: data.text,
      encoding: "utf8",
    });
    if (result.error) throw new Error(`无法运行 pandoc：${result.error.message}`);
    if (result.status !== 0) throw new Error(`pandoc 渲染失败\n${result.stderr}`);
    report(null, result.stderr);
    fragments.set(data.text, result.stdout);
  }
  return fragments.get(data.text);
}

// 文章里的 {{ }} 和 {% %} 不再有特殊含义
render.disableNunjucks = true;
renderSync.disableNunjucks = true;

// .ipynb 到这里时已经被 scripts/notebook.js 摊平成 markdown 了
for (const ext of ["md", "markdown", "ipynb"]) {
  hexo.extend.renderer.register(ext, "html", renderSync, true);
  hexo.extend.renderer.register(ext, "html", render);
}
