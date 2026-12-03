// 把一篇文章转成 PDF：pandoc 出 LaTeX，latexmk + xelatex 编译。
//
// 文章里的扩展写法（提示框、折叠、卡片链接、TikZ……）和网页共用同一组 filter，
// 见 pandoc/defaults.yaml。这里只准备 PDF 特有的东西：导言区、公式宏、标题层级。

const fs = require("fs");
const yaml = require("js-yaml");
const _ = require("lodash");
const child_process = require("child_process");
const path = require("path");
const moment = require("moment");
const { Command } = require("commander");

const pandocDir = path.join(__dirname, "..", "pandoc");
const { flatten } = require(path.join(pandocDir, "ipynb2md"));

/**
 * 读一篇文章的 markdown。notebook 文章先摊平（pandoc/ipynb2md.js）；取出来的图用本地路径引用，
 * 其中的 plotly 图由 pandoc/filters/plot.lua 导出成 PDF。
 */
function readPost(inFile) {
  const text = fs.readFileSync(inFile, "utf8");
  if (!inFile.endsWith(".ipynb")) return text;
  const assetDir = path.join(__dirname, "..", ".cache", "plot");
  return flatten(text, {
    assetDir,
    assetRef: (name) => path.join(assetDir, name),
    warn: (message) => console.warn(`⚠️  ${message}`),
  });
}

/**
 * 把 _config.yml 里给 MathJax 定义的宏翻译成 LaTeX，写进 macros.tex。
 *
 * 这些宏只在公式里生效，和网页上一样。不能全局 \renewcommand：有的宏和 TeX 自己的命令重名，
 * 比如 \empty 被改掉以后，靠它判断"是否为空"的宏包就会报错（删除线就是这样坏的）。
 *
 * 以 R: "\\mathbb{R}" 为例，生成：
 *   \newcommand{\mathmacroR}{\mathbb{R}}   定义存在一个不会重名的名字下
 *   \let\R\mathmacroR                       每次进入数学模式时执行（\everymath、\everydisplay）
 *   \providecommand{\R}{\mathmacroR}       公式外的定义，不覆盖已有命令。
 *                                           标题里的公式写进目录时会在公式外展开，没有定义就报错
 */
function makeMacros(outDir, hexoConfig) {
  const macros = hexoConfig.mathjax?.extension_options?.macros;
  const define = _.map(macros, (def, name) => {
    const body = _.isArray(def) ? `[${def[1]}]{${def[0]}}` : `{${def}}`;
    return `\\newcommand{\\mathmacro${name}}${body}\\providecommand{\\${name}}{\\mathmacro${name}}`;
  });
  const use = _.map(macros, (def, name) => `\\let\\${name}\\mathmacro${name}`);
  const lines = [
    ...define,
    `\\newcommand{\\usemathmacros}{${use.join("")}}`,
    `\\everymath\\expandafter{\\the\\everymath\\usemathmacros}`,
    `\\everydisplay\\expandafter{\\the\\everydisplay\\usemathmacros}`,
    // Pandoc generate `\[` and `\]` for math block, but we want numbered equations
    `\\renewcommand{\\[}{\\begin{equation}}`,
    `\\renewcommand{\\]}{\\end{equation}}`,
  ];
  const file = path.join(outDir, "macros.tex");
  fs.writeFileSync(file, lines.join("\n"));
  return file;
}

function getGitUpdatedTime(filepath) {
  const stdout = child_process.execFileSync("git", [
    "log",
    "-1",
    "--pretty=format:%cI",
    filepath,
  ]);
  const result = moment(stdout.toString().trim());
  if (result.isValid()) {
    return result;
  } else {
    return null;
  }
}

function retriveDateFromFilename(filename) {
  const RE_FILENAME = /^(\d{4}-\d{1,2}-\d{1,2})-(.*)$/;
  const basename = path.basename(filename, path.extname(filename));
  const match = basename.match(RE_FILENAME);
  if (!match) {
    return getGitUpdatedTime(filename) || moment();
  } else {
    return moment(match[1], "YYYY-M-D");
  }
}

/**
 * 补全 front matter，正文不动：
 *   - PDF 标题页需要的作者和日期
 *   - header-includes：pandoc/preamble.tex 加上文章自己写的导言区。
 *     不用 --include-in-header，因为它会让 pandoc 忽略文章里的 header-includes。
 * 文章标了 nopdf 时返回空字符串。
 */
function prepareMarkdown(inFile, hexoConfig) {
  let mdText = readPost(inFile);

  const frontMatter = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  const data = frontMatter ? yaml.load(frontMatter[1]) : {};
  _.defaults(data, {
    author: hexoConfig.author,
    date: retriveDateFromFilename(inFile).format("YYYY-MM-DD"),
  });
  if (data.nopdf) {
    return "";
  }
  const preamble = fs.readFileSync(path.join(pandocDir, "preamble.tex"), "utf8");
  const includes = [preamble, data["header-includes"]].flat().filter(Boolean);
  // 包成原始 LaTeX 块，pandoc 就不会把里面的内容当 markdown 解析
  data["header-includes"] = "```{=latex}\n" + includes.join("\n") + "\n```\n";
  mdText = mdText.replace(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/, "");
  return `---\n${yaml.dump(data)}---\n${mdText}`;
}

function makePdf(inputMdFile, outputPdfFile, options = {}) {
  const {
    tempDir = ".cache/pdf",
    configFile = "_config.yml",
    verbose = false,
    dryRun = false,
  } = options;

  if (verbose) {
    console.log(`📝 Converting: ${inputMdFile}`);
    console.log(`📄 Output: ${outputPdfFile}`);
    console.log(`🗂️  Temp directory: ${tempDir}`);
  }

  fs.mkdirSync(path.dirname(outputPdfFile), { recursive: true });
  const tempMediaDir = path.join(tempDir, "media");
  fs.mkdirSync(tempMediaDir, { recursive: true });

  const hexoConfig = yaml.load(fs.readFileSync(configFile, "utf8"));

  if (verbose) console.log("🔄 Preparing Markdown...");
  const markdown = prepareMarkdown(inputMdFile, hexoConfig);
  if (markdown === "") {
    console.log(`⏭️  Skip ${inputMdFile} due to nopdf flag`);
    return;
  }

  if (verbose) console.log("🔧 Generating LaTeX macros...");
  const macrosFile = makeMacros(tempDir, hexoConfig);

  // links.lua 用这两项把站内链接改写成完整网址
  const sourceDir = path.resolve(hexoConfig.source_dir || "source");
  const sourcePath = path
    .relative(sourceDir, path.resolve(inputMdFile))
    .split(path.sep)
    .join("/");

  const args = [
    "-d",
    path.join(pandocDir, "defaults.yaml"),
    "--lua-filter",
    path.join(pandocDir, "filters", "pdf-headings.lua"),
    "-s",
    "-o",
    outputPdfFile,
    "--pdf-engine=latexmk",
    `--pdf-engine-opt=-outdir=${tempDir}`,
    "--pdf-engine-opt=-xelatex",
    "-V",
    "geometry:margin=1in",
    `--include-before-body=${macrosFile}`,
    `--extract-media=${tempMediaDir}`,
    "--number-sections",
    "-M",
    `source-path=${sourcePath}`,
    "-M",
    `site-url=${hexoConfig.url}`,
  ];

  if (verbose || dryRun) {
    console.log("🔨 Pandoc command:");
    console.log(["pandoc", ...args].join(" "));
  }

  if (dryRun) {
    console.log("🚫 Dry run mode - not executing command");
    return;
  }

  try {
    if (verbose) console.log("🚀 Running pandoc...");
    child_process.execFileSync("pandoc", args, {
      input: markdown,
      stdio: ["pipe", "inherit", "inherit"],
    });
    console.log(`✅ PDF generated successfully: ${outputPdfFile}`);
  } catch (e) {
    console.error("❌ Error generating PDF:");
    console.error(e.toString());
    process.exit(1);
  }
}

if (require.main === module) {
  const program = new Command();

  program
    .name("pdf-maker")
    .description("Convert Markdown files to PDF using Pandoc and LaTeX")
    .version("1.0.0")
    .argument("<input>", "Input Markdown (.md) or notebook (.ipynb) file path")
    .argument("[output]", "Output PDF file path (optional)")
    .option(
      "-t, --temp-dir <dir>",
      "Temporary directory for processing",
      ".cache/pdf"
    )
    .option("-c, --config <file>", "Hexo config file path", "_config.yml")
    .option("-v, --verbose", "Enable verbose output", false)
    .option("-n, --dry-run", "Show command without executing", false)
    .helpOption("-h, --help", "Display help for command")
    .addHelpText(
      "after",
      `
Examples:
  $ node pdf-maker.js input.md                    # Convert to pdf/input.pdf
  $ node pdf-maker.js input.md output.pdf         # Convert to specific output
  $ node pdf-maker.js input.md -v                 # Verbose output
  $ node pdf-maker.js input.md -n                 # Dry run (show command only)
  $ node pdf-maker.js input.md -t /tmp/pdf        # Use custom temp directory
  $ node pdf-maker.js input.md -c my-config.yml   # Use custom config file

Dependencies:
  This tool requires pandoc and latexmk to be installed and available in PATH.
    `
    )
    .action((input, output, options) => {
      // Validate input file
      if (!fs.existsSync(input)) {
        console.error(`❌ Error: Input file does not exist: ${input}`);
        process.exit(1);
      }

      if (!input.endsWith(".md") && !input.endsWith(".ipynb")) {
        console.error(
          `❌ Error: Input file must be a Markdown file (.md) or a notebook (.ipynb): ${input}`
        );
        process.exit(1);
      }

      // Validate config file
      if (!fs.existsSync(options.config)) {
        console.error(
          `❌ Error: Config file does not exist: ${options.config}`
        );
        process.exit(1);
      }

      // Generate output path if not provided
      const outputPath =
        output ||
        path.join("pdf", path.basename(input, path.extname(input)) + ".pdf");

      // Check if pandoc is available
      try {
        child_process.execSync("pandoc --version", { stdio: "ignore" });
      } catch (e) {
        console.error(
          "❌ Error: pandoc is not installed or not available in PATH"
        );
        console.error("Please install pandoc from https://pandoc.org/");
        process.exit(1);
      }

      // Check if latexmk is available
      try {
        child_process.execSync("latexmk --version", { stdio: "ignore" });
      } catch (e) {
        console.error(
          "❌ Error: latexmk is not installed or not available in PATH"
        );
        console.error(
          "Please install a TeX distribution (e.g., TeX Live, MiKTeX)"
        );
        process.exit(1);
      }

      if (options.verbose) {
        console.log("🔍 PDF Maker Configuration:");
        console.log(`   Input: ${input}`);
        console.log(`   Output: ${outputPath}`);
        console.log(`   Config: ${options.config}`);
        console.log(`   Temp Dir: ${options.tempDir}`);
        console.log(`   Verbose: ${options.verbose}`);
        console.log(`   Dry Run: ${options.dryRun}`);
        console.log("");
      }

      // Convert the file
      makePdf(input, outputPath, {
        tempDir: options.tempDir,
        configFile: options.config,
        verbose: options.verbose,
        dryRun: options.dryRun,
      });
    });

  program.parse();
}
