#!/usr/bin/env node
// 把一张 TikZ 图渲染成 SVG。由 pandoc/filters/tikz.lua 调用，也可以手动跑：
//
//   node pandoc/tikz2svg.js < 图.tex > 图.svg
//
// 输入是导言区加 \begin{document}...\end{document}。引擎是 node-tikzjax：
// 一个编译成 WebAssembly 的 TeX，输出里的文字是 <text>，靠网页字体显示。

const path = require("path");

// 不经过 yarn 直接运行时，手动接上 Yarn PnP 才能找到依赖
if (!process.versions.pnp) {
  try {
    require(path.join(__dirname, "..", ".pnp.cjs")).setup();
  } catch {
    // 用 node_modules 的环境不需要
  }
}

// node-tikzjax 的引擎是 8 位的，排不了中文。这段宏让每个汉字变成一个 1em 宽、一行高的空盒子，
// 同时用转换器认识的 dvisvgm:raw 指令在那个位置插一个 <text>，字由浏览器画。
// 只处理三字节的 UTF-8（U+3000 以后的汉字和全角标点）。
const cjkMacros = String.raw`
\makeatletter
\begingroup\catcode` + "`" + String.raw`\&=12 \catcode` + "`" + String.raw`\#=12 \gdef\cjk@ent{&#}\endgroup
\def\cjk@box#1#2#3{\hbox to 1em{\strut\special{dvisvgm:raw <text x="{?x}" y="{?y}" font-size="\f@size" class="cjk">\cjk@ent\the\numexpr(` + "`" + String.raw`#1-224)*4096+(` + "`" + String.raw`#2-128)*64+(` + "`" + String.raw`#3-128)\relax;</text>}\hss}}
\def\cjk@emit#1#2#3{%
  \ifmmode\text{\cjk@box#1#2#3}%
  \else\leavevmode\cjk@box#1#2#3\penalty\z@\hskip\z@ plus .08em\relax\fi}
\let\cjk@orig@three\UTFviii@three@octets
\def\UTFviii@three@octets#1#2#3{%
  \ifnum` + "`" + String.raw`#1>"E2 \expandafter\@firstoftwo\else\expandafter\@secondoftwo\fi
  {\cjk@emit#1#2#3}{\cjk@orig@three#1#2#3}}
\makeatother
`;

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const source = Buffer.concat(chunks).toString("utf8");

  const tikzjax = require("node-tikzjax");
  const tex2svg = tikzjax.default || tikzjax;
  const options = {
    texPackages: { amsmath: "" }, // 中文宏里的 \text 需要
    addToPreamble: cjkMacros,
  };

  let svg;
  try {
    svg = await tex2svg(source, options);
  } catch (error) {
    // 失败时再跑一遍，把 TeX 的日志打到 stderr 上
    const log = console.log;
    console.log = (...args) => process.stderr.write(args.join(" ") + "\n");
    await tex2svg(source, { ...options, showConsole: true }).catch(() => {});
    console.log = log;
    throw error;
  }

  // &apos; 是 XML 才有的实体，后面处理网页的 MathJax 不认识
  svg = svg.replace(/&apos;/g, "&#39;");
  process.stdout.write(svg);
}

main().catch((error) => {
  process.stderr.write(`tikz2svg: ${error.message}\n`);
  process.exit(1);
});
