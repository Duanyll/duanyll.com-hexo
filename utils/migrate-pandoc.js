// 一次性迁移：把文章里的 Stellar tag 改写成 pandoc 语法。
//
//   node utils/migrate-pandoc.js          改写 source/ 下所有 markdown
//   node utils/migrate-pandoc.js --check  只统计，不写文件
//
// 所有 tag 都独占一行，所以按行处理，代码块里的内容不动。

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const check = process.argv.includes("--check");
const stats = {};
const count = (name) => (stats[name] = (stats[name] || 0) + 1);

function listMarkdown(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "_drafts" ? [] : listMarkdown(full);
    return entry.name.endsWith(".md") ? [full] : [];
  });
}

// {% box 标题 color:x %} 的标题和颜色决定提示框类型
function boxType(title, color) {
  if (color === "red") return "danger";
  if (color === "yellow" || color === "orange") return "warning";
  if (color === "green") return "tip";
  if (/^(注意|重要提示|警告)/.test(title)) return "warning";
  if (/^提示/.test(title)) return "tip";
  return "note";
}

// "open:true color:red 标题 里的 空格" -> { options: {open, color}, title }
function parseArgs(text, keys) {
  const options = {};
  const title = [];
  for (const word of text.trim().split(/\s+/).filter(Boolean)) {
    const match = word.match(/^(\w+):(.*)$/);
    if (match && keys.includes(match[1])) options[match[1]] = match[2];
    else title.push(word);
  }
  return { options, title: title.join(" ") };
}

function migrateBody(lines) {
  const out = [];
  let fence = null; // 当前所在代码块的围栏
  let gallery = false;
  let skipBlank = false; // 丢掉接下来的空行
  let needBlank = false; // 下一行不是空行的话补一个

  // 块的开头：前面要有空行
  const open = (line) => {
    if (out.length && out[out.length - 1].trim() !== "") out.push("");
    out.push(line);
    skipBlank = true;
  };
  // 块的结尾：去掉正文末尾的空行，后面补一个空行。
  // 正文以列表或引用结尾时，结尾的 ::: 前面要留一个空行，否则 prettier 会把它并进列表项里
  const close = () => {
    while (out.length && out[out.length - 1].trim() === "") out.pop();
    if (out.length && /^\s*([-*+]|\d+[.)])\s|^\s*>|^\s{2,}\S/.test(out[out.length - 1])) out.push("");
    out.push(":::");
    needBlank = true;
  };
  // 独占一段的一行
  const paragraph = (line) => {
    open(line);
    skipBlank = false;
    needBlank = true;
  };

  for (let line of lines) {
    // 拼错的语言名
    line = line.replace(/^```mathamatica\s*$/, () => (count("typo-mathamatica"), "```mathematica"));

    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const [, marker, rest] = fenceMatch;
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && rest.trim() === "") fence = null;
    }
    const tag = !fence && !fenceMatch && line.match(/^\s*\{%-?\s*(\w+)\s*(.*?)\s*-?%\}\s*$/);

    if (skipBlank) {
      if (line.trim() === "") continue;
      skipBlank = false;
    }
    if (needBlank) {
      needBlank = false;
      if (line.trim() !== "") out.push("");
    }

    if (!tag) {
      if (!fence) {
        // ![> 图注](url) 是以前用来绕过 image tag 的写法
        line = line.replace(/!\[> ?([^\]]*)\]/g, (_, alt) => (count("image-prefix"), `![${alt}]`));
      }
      if (gallery && line.trim() === "") continue; // gallery 里的图一行一张
      out.push(line);
      continue;
    }

    const [, name, args] = tag;
    if (name === "link") {
      const url = args.split(/\s+/)[0];
      count("link");
      paragraph(url);
    } else if (name === "folding") {
      const { options, title } = parseArgs(args, ["open", "color", "child"]);
      count(options.open === "true" ? "fold-open" : "fold");
      open(options.open === "true" ? "::: fold-open" : "::: fold");
      out.push(title, "");
    } else if (name === "box") {
      const { options, title } = parseArgs(args, ["color", "child"]);
      const type = boxType(title, options.color);
      count("box -> " + type);
      open("::: " + type);
      if (title) out.push(`**${title}**`, "");
    } else if (name === "endfolding" || name === "endbox") {
      close();
    } else if (name === "swiper") {
      count("gallery");
      open("::: gallery");
      gallery = true;
    } else if (name === "endswiper") {
      close();
      gallery = false;
    } else if (name === "frame") {
      const img = args.match(/img:(\S+)/);
      count("frame");
      paragraph(`![](${img[1]}){width=320px}`);
    } else if (name === "raw" || name === "endraw") {
      count(name);
      skipBlank = true;
    } else {
      count("unknown tag: " + name);
      out.push(line);
    }
  }
  return out;
}

function migrateFile(file) {
  const source = fs.readFileSync(file, "utf8");
  const match = source.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)([\s\S]*)$/);
  let frontMatter = match ? match[1] : "";
  const body = match ? match[2] : source;

  // 这两个开关以前用来按文章加载插件，现在不需要了
  frontMatter = frontMatter.replace(/^(mermaid|tikzjax): true\r?\n/gm, (line, key) => (count("front matter " + key), ""));

  const result = frontMatter + migrateBody(body.split("\n")).join("\n");
  if (result === source) return false;
  if (!check) fs.writeFileSync(file, result);
  return true;
}

// 卡片链接写成裸网址。逐个确认 pandoc 会把整个网址识别成一个链接。
function verifyBareUrls(files) {
  const urls = [];
  for (const file of files) {
    let fence = false;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (/^\s*(```|~~~)/.test(line)) fence = !fence;
      if (!fence && /^https?:\/\/\S+$/.test(line)) urls.push({ file, url: line });
    }
  }
  const ast = JSON.parse(
    execFileSync("pandoc", ["-f", "markdown+autolink_bare_uris", "-t", "json"], {
      input: urls.map((u) => u.url).join("\n\n"),
    })
  );
  let bad = 0;
  ast.blocks.forEach((block, i) => {
    const inlines = block.c;
    const ok = block.t === "Para" && inlines.length === 1 && inlines[0].t === "Link" && inlines[0].c[2][0] === urls[i].url;
    if (!ok) {
      bad++;
      console.log(`  不是完整的裸链接：${urls[i].file}: ${urls[i].url}`);
    }
  });
  console.log(`裸网址段落 ${urls.length} 个，其中解析不完整的 ${bad} 个`);
}

const files = listMarkdown("source");
const changed = files.filter(migrateFile);
console.log(`${check ? "需要改写" : "改写了"} ${changed.length} / ${files.length} 个文件`);
for (const [name, n] of Object.entries(stats).sort()) console.log(`  ${name}: ${n}`);
if (!check) verifyBareUrls(files);
