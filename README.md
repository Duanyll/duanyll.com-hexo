# duanyll.com-hexo

[![Hexo build](https://github.com/Duanyll/duanyll.com-hexo/actions/workflows/hexo.yml/badge.svg)](https://github.com/Duanyll/duanyll.com-hexo/actions/workflows/hexo.yml) [![pages-build-deployment](https://github.com/Duanyll/duanyll.com-hexo/actions/workflows/pages/pages-build-deployment/badge.svg)](https://github.com/Duanyll/duanyll.com-hexo/actions/workflows/pages/pages-build-deployment)

Duanyll's new blog, can be visited at [duanyll.com](https://duanyll.com).

To build this site, you have to

1. Clone the repository
2. Install Pandoc 3.14 into the path
3. Run `yarn`
4. Run `yarn build`

And the static site will be inside the `public` folder. Refer to [.github\workflows\hexo.yml](.github/workflows/hexo.yml) for CI build process.

## Markdown Writing Extensions

Posts are written in [Pandoc Markdown](https://pandoc.org/MANUAL.html#pandocs-markdown) and rendered by Pandoc for both the website and the PDF export. Everything beyond plain Pandoc is implemented as a Lua filter in [pandoc/filters](pandoc/filters); each file starts with a description of the syntax it handles. [pandoc/defaults.yaml](pandoc/defaults.yaml) lists them in order, and [scripts/pandoc.js](scripts/pandoc.js) is the glue that makes Hexo call Pandoc. No Hexo tag plugins (`{% ... %}`) are used.

### Link Cards

A URL in a paragraph of its own becomes a card. The title, description and icon are fetched in the browser. To set the title yourself, write a normal link with the `card` class.

```markdown
https://github.com/duanyll/duanyll.com-hexo

[A custom title](https://example.com){.card}
```

### Callouts and Folds

Fenced divs named `note`, `tip`, `warning` or `danger` become callouts. A first paragraph that is entirely bold is the title. `fold` (collapsed) and `fold-open` (expanded) become `<details>`, with the first paragraph as the summary. The two can be combined as `::: {.fold .warning}`. A blank line is required before the opening `:::`, and before the closing `:::` when the body ends with a list or a quote (otherwise Prettier folds the fence into the last item). The build warns about any `:::` that ends up as plain text.

```markdown
::: warning
**Optional title**

Body. Lists, code blocks and math all work here.
:::

::: fold
Summary line

Body.
:::
```

Any other `::: name` or `[text]{.name}` is passed through as a `<div>` or `<span>` with that class, so a new effect only needs CSS.

### Figures and Galleries

An image with alt text, alone in a paragraph, becomes a figure with the alt text as its caption (Markdown and math are allowed in it). An image with empty alt text has no caption. Wrap several images in a `gallery` div to lay them out in a row.

```markdown
![Caption with $x^2$](https://example.com/a.png){width=60%}

::: gallery
![](https://example.com/a.png)
![](https://example.com/b.png)
:::
```

### Math Macros

[.vscode/settings.json](.vscode/settings.json) and [_config.yml](_config.yml) contain math macros to make writing math easier. [.vscode/settings.json](.vscode/settings.json) defines macros for KaTeX rendering in the [Markdown All in One](https://marketplace.visualstudio.com/items?itemName=yzhang.markdown-all-in-one) VSCode extension, while [_config.yml](_config.yml) defines macros for MathJax rendering in Hexo. All maths are rendered to SVGs at build time and embedded in the HTML. This wastes bandwidth but actually makes the site faster than rendering math on the client side.

### URL Conversion

Markdown links referring to other markdown files will be converted to correct URLs. To trigger the conversion, the URL should begin with `/` (relative to project root) or `./` (relative to current directory). For example, `[link text](/source/_posts/oi/2018-10-16-Simulate-Anneal.md)` will be converted to `/2018/10/16/Simulate-Anneal/`. This allows to navigate to other posts within Visual Studio Code.

### TikZ Graphics

TikZ pictures are written as raw LaTeX blocks. On the website they are rendered to SVG at build time by [node-tikzjax](https://github.com/prinsss/node-tikzjax) (see [pandoc/tikz2svg.js](pandoc/tikz2svg.js)); in the PDF they are compiled by LaTeX itself. Packages and TikZ libraries go into `header-includes` in the front matter. Chinese labels are supported.

`````
---
header-includes: |
  \usetikzlibrary{positioning, arrows.meta}
---

```{=latex}
\begin{tikzpicture}
\draw (0,0) -- (1,1);
\end{tikzpicture}
```
`````

## PDF Export

This site supports exporting posts to PDF files via Pandoc and LaTeX. All above Markdown extensions are supported in the PDF export. To export a post to PDF, run the following command:

```bash
yarn make-pdf source/_posts/your-post.md
```

## Known Issues

Due to the limitations of `hexo-related-popular-posts` and other plugins, live updates in `yarn server` will always fail. Always restart the server after making changes to the posts.