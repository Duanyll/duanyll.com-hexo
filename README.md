# duanyll.com-hexo

[![Hexo build](https://github.com/Duanyll/duanyll.com-hexo/actions/workflows/hexo.yml/badge.svg)](https://github.com/Duanyll/duanyll.com-hexo/actions/workflows/hexo.yml) [![pages-build-deployment](https://github.com/Duanyll/duanyll.com-hexo/actions/workflows/pages/pages-build-deployment/badge.svg)](https://github.com/Duanyll/duanyll.com-hexo/actions/workflows/pages/pages-build-deployment)

Duanyll's new blog, can be visited at [duanyll.com](https://duanyll.com).

To build this site, you have to

1. Clone the repository
2. Install Pandoc 3.14 into the path
3. Run `yarn`
4. Run `yarn build`

And the static site will be inside the `public` folder. Refer to [.github\workflows\hexo.yml](.github/workflows/hexo.yml) for CI build process.

## Writing Posts

Posts are written in [Pandoc Markdown](https://pandoc.org/MANUAL.html#pandocs-markdown) and rendered by Pandoc for both the website and the PDF export. Everything beyond plain Pandoc is implemented as a Lua filter in [pandoc/filters](pandoc/filters); each file starts with a description of the syntax it handles.

The syntax is documented in two files that are pages of the site as well. Each of them is the reference and the visual test for what it describes:

- [source/about/markdown.md](source/about/markdown.md), published at [duanyll.com/about/markdown](https://duanyll.com/about/markdown): link cards, callouts, figures, wide layouts, math, TikZ, links between posts, and how notebook posts are written. Every example on it is rendered from the source shown above it.
- [source/_posts/tech/2026-12-3-Distill-Layout.ipynb](source/_posts/tech/2026-12-3-Distill-Layout.ipynb), a notebook post that shows the wide layouts with interactive Plotly figures.

## PDF Export

This site supports exporting posts to PDF files via Pandoc and LaTeX. All Markdown extensions are supported in the PDF export. To export a post to PDF, run the following command:

```bash
yarn make-pdf source/_posts/your-post.md
```

Notebook posts (`.ipynb`) work too. Their Plotly figures are exported as vector graphics, which needs `uv sync` and a local Chrome.

## Known Issues

Due to the limitations of `hexo-related-popular-posts` and other plugins, live updates in `yarn server` will always fail. Always restart the server after making changes to the posts.